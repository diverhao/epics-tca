import { CARepeaterLauncher } from "../CARepeater/CARepeaterLauncher";
import { Channel } from "../Channel/Channel";
import { Environment, type type_environment_name } from "../Global/Environment";
import { GlobalMethods, type_log_levels } from "../Global/GlobalMethods";
import { Intervals } from "../Intervals/Intervals";
import { TCPTransports } from "../TCPTransport/TCPTransports";
import { Timeouts } from "../Timeouts/Timeouts";
import { UDPTransport } from "../UDPTransport/UDPTransport";
import { ReadWriteIos } from "./ReadWriteIos";

// seconds, as in libca (udpiiu.h)
const BEACON_ANOMALY_SEARCH_PERIOD = 5;

/**
 * Life cycle of the context 
 */
export enum Context_STATES {
    NOT_INITIALIZED, // initial state
    INITIALIZING, // when Context.initialize() is running
    INITIALIZED, // Context.initialize() finishes successfully
    DESTROYED, // destroyed the whole thing
}

(BigInt.prototype as any).toJSON = function () {
    return Number(this);
};

/**
 * CA and PVA client, with all its channels and connections
 */
export class Context {
    private state: Context_STATES = Context_STATES.NOT_INITIALIZED;
    private readonly envInstance: Environment;

    // Lists of all channels. A PV name can be any text, e.g. "constructor", so the lists by name must not inherit the properties 
    // of Object. TCPTransport has another list of the channels of its server.
    private nextChannelClientID: number = 0;
    private readonly resolvedChannelsByClientID: Record<string, Channel> = {};
    // CA and PVA channels are in the same list, the key is the name with the protocol, e.g. ca://PV
    private readonly resolvedChannelsByName: Record<string, Channel> = Object.create(null);
    private readonly unresolvedCaChannelsByClientID: Record<string, Channel> = {};
    private readonly unresolvedCaChannelsByName: Record<string, Channel> = Object.create(null);
    private readonly unresolvedPvaChannelsByClientID: Record<string, Channel> = {};
    private readonly unresolvedPvaChannelsByName: Record<string, Channel> = Object.create(null);

    // asynchronous
    private readonly readWriteIos: ReadWriteIos = new ReadWriteIos();
    private readonly intervals: Intervals = new Intervals();
    private readonly timeouts: Timeouts = new Timeouts();
    // there was another anomaly while beaconAnomalyCallback() paused
    private beaconAnomalyIsPending: boolean = false;

    // possibly multiple TCPTransports for a client
    private readonly tcpTransports: TCPTransports = new TCPTransports();
    // one UDPTransport for a context
    private readonly udpTransport: UDPTransport;

    private readonly caRepeaterLauncher: CARepeaterLauncher;

    /**
     * @param {Record<string, string>} userEnv EPICS environment variables, they have priority over those of the operating system
     */
    constructor(userEnv: Record<string, string> = {}, logLevel: type_log_levels = type_log_levels.error) {
        // it is often given to a timer or an event without its object
        this.destroyHard = this.destroyHard.bind(this);
        GlobalMethods.logLevel = logLevel;
        this.envInstance = new Environment(userEnv);
        // only create socket, no binding or listening yet
        this.udpTransport = new UDPTransport(this);
        this.caRepeaterLauncher = new CARepeaterLauncher(this.getEnv("EPICS_CA_REPEATER_PORT"), this.getEnv("EPICS_CA_REPEATER_CLIENT_CHECK_TIME"));
    }

    /**
     * Initialize the Context. It can be done only once.
     * 
     * (1) start a CA repeater if there is none on this computer
     * 
     * (2) bind 2 UDP ports, one for CA/PVA communication, one for listening to PVA beacon signal
     *     the program blocks here, it won't be able to run without UDP
     * 
     * (3) register to CA repeater, send 0x18 to CA repeater every second until replies
     * 
     * (4) start to search PVs
     * 
     * (5) start to periodically check if CA repeater exist
     *     if not, create the repeater and register it
     * 
     * @throws when there is no UDP port, the Context is destroyed then
     */
    async initialize() {
        if (this.state !== Context_STATES.NOT_INITIALIZED) {
            GlobalMethods.infoLog(`EPICS context is ${Context_STATES[this.state]}, it cannot be initialized again.`);
            return;
        }
        GlobalMethods.infoLog("Initializing CA context");
        this.state = Context_STATES.INITIALIZING;

        // (1)
        // do not have to block, the program can still run without CA repeater
        void this.caRepeaterLauncher.start();

        // (2)
        try {
            await this.udpTransport.open();
        } catch (e) {
            if (this.getState() === Context_STATES.DESTROYED) {
                // the program ends
                return;
            }
            this.destroyHard();
            throw new Error(`EPICS channels cannot be used, there is no UDP port to search them. ${e}`);
        }

        // (3)
        // do not have to block, the program can still run without registering to CA repeater
        void this.udpTransport.registerToCARepeater();

        // (4)
        this.udpTransport.startToSearchBulkPVs();

        // (5)
        this.checkCaRepeater();

        this.state = Context_STATES.INITIALIZED;
        GlobalMethods.infoLog("CA context initialization succeed!");
    }

    // ------------------------ CA repeater -------------------------

    /**
     * Periodically checks if the CA repeater is running. If not, start the CA repeater.
     * 
     * Also register again in every period: a CA repeater that was started by another program in the meantime does not know us.
     */
    private checkCaRepeater() {
        // not immediately, the CA repeater has just been started and has not bound its port yet
        this.intervals.start("CHECK_CA_REPEATER", this.getEnv("EPICS_CA_REPEATER_THREAD_CHECK_TIME"), () => {
            void this.caRepeaterLauncher.start();
            void this.udpTransport.registerToCARepeater();
        }, false);
    }

    // ----------------------- channel ------------------------------

    /**
     * Create, find, and connect a channel. See Channel.connect() for the steps.
     * 
     * If the channel already exists, e.g. it is being created for another caller or it is searched again after
     * its IOC is stopped, this function waits for the same connection and returns the same Channel object.
     * 
     * A channel is never given up by itself: if the server cannot be connected, or it refuses the channel, the PV is
     * searched again. This ends with Channel.destroyHard(), or when the timeout of the call that created the channel is over.
     * 
     * This function does not throw an exception.
     * 
     * @param {string} name Channel name, without the ca:// or pva:// prefix
     * 
     * @param {"pva" | "ca"}  EPICS protocol to use, "pva" or "ca"
     * 
     * @param {number | undefined} Timeout for creation in unit of second. undefined means never timeout
     * 
     * @returns {Promise<Channel | undefined>} If failed, return undefined.
     * 
     */
    async createChannel(
        name: string,
        protocol: "ca" | "pva",
        creationTimeout: number | undefined = undefined,
        serverSchedulingPriority: number = this.getEnv("EPICS_CA_SCHEDULING_PRIORITY_DEFAULT"),
    ): Promise<Channel | undefined> {
        GlobalMethods.infoLog("Creating channel", name);
        // Context must have been initialized
        if (this.state !== Context_STATES.INITIALIZED) {
            GlobalMethods.errorLog("Context initialization failed, quit creating channel");
            return undefined;
        }

        const existingChannel = this.getChannel(name, protocol);
        const channel = existingChannel ?? new Channel(this, name, protocol, serverSchedulingPriority);

        const connected = channel.connect();
        if (creationTimeout === undefined) {
            return await connected ? channel : undefined;
        }

        let timer: NodeJS.Timeout | undefined = undefined;
        const timeout = new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), creationTimeout * 1000);
        });
        const inTime = await Promise.race([connected, timeout]);
        clearTimeout(timer);
        if (inTime) {
            return channel;
        }
        // do not take the channel away from the caller that created it
        if (existingChannel === undefined) {
            GlobalMethods.infoLog(`Channel ${name} creation timeout, ${creationTimeout} seconds`);
            void channel.destroyHard();
        }
        return undefined;
    }

    // ---------------------- beacon ------------------------

    /**
     * This function is invoked by UDPTransport whenever a beacon anomaly is detected, or when the PVs can be searched at another
     * address.
     * 
     * It restarts the search of all unresolved channels, at most every BEACON_ANOMALY_SEARCH_PERIOD seconds. The first 
     * anomaly has an immediate effect. Those that follow shortly after are answered together at the end of the period, 
     * otherwise each IOC of a large site would start its own burst of broadcasts, e.g. after a power failure.
     */
    beaconAnomalyCallback() {
        if (this.state === Context_STATES.DESTROYED) {
            return;
        }
        if (this.timeouts.isRunning("BEACON_ANOMALY")) {
            this.beaconAnomalyIsPending = true;
            return;
        }
        GlobalMethods.infoLog("Beacon anomaly: restart search for unresolved channels");
        for (const channels of [this.unresolvedCaChannelsByName, this.unresolvedPvaChannelsByName]) {
            Object.values(channels).forEach(channel => channel.boostSearch());
        }
        this.timeouts.start("BEACON_ANOMALY", BEACON_ANOMALY_SEARCH_PERIOD, () => {
            if (this.beaconAnomalyIsPending) {
                this.beaconAnomalyIsPending = false;
                this.beaconAnomalyCallback();
            }
        });
    }

    // -------------------- destroy -------------------------

    /**
     * Destroy hard the Context. 
     * 
     * There is no destroySoft for Context. Once it is destroyed, nothing can be recovered.
     * 
     * (1) clear all timers and reject all read/write IOs
     * 
     * (2) quit the CA repeater if it is our thread. If the program is terminated from outside (e.g. pkill), the thread is 
     *     terminated automatically. The caRepeater of an EPICS installation goes on.
     * 
     * (3) destroy all channels hard
     * 
     * (4) close all TCPTransport and the UDPTransport
     */
    destroyHard() {
        if (this.state === Context_STATES.DESTROYED) {
            return;
        }
        GlobalMethods.infoLog("destroy hard context ...")
        this.state = Context_STATES.DESTROYED;

        // (1)
        this.intervals.clearAll();
        this.timeouts.clearAll();
        this.readWriteIos.rejectAllIos("Context destroyed hard");

        // (2)
        this.caRepeaterLauncher.quit();

        // (3)
        for (const channels of [this.unresolvedCaChannelsByName, this.unresolvedPvaChannelsByName, this.resolvedChannelsByName]) {
            Object.values(channels).forEach(channel => void channel.destroyHard());
        }

        // (4)
        this.tcpTransports.destroyHard();
        this.udpTransport.destroyHard();
    }

    // ----------------- getters ---------------------

    getState(): Context_STATES {
        return this.state;
    }

    getEnvInstance(): Environment {
        return this.envInstance;
    }

    /**
     * Get the value of an environment variable
     */
    getEnv<Name extends type_environment_name>(name: Name) {
        return this.envInstance.getEnv(name);
    }

    getUdpTransport(): UDPTransport {
        return this.udpTransport;
    }

    getTcpTransports(): TCPTransports {
        return this.tcpTransports;
    }

    getReadWriteIos(): ReadWriteIos {
        return this.readWriteIos;
    }

    getIntervals(): Intervals {
        return this.intervals;
    }

    /**
     * Get a new ID for a channel, it is unique in this Context
     */
    obtainChannelClientID(): number {
        return this.nextChannelClientID++;
    }

    /**
     * @param {string} name Channel name, without the ca:// or pva:// prefix
     */
    getChannel(name: string, protocol: "ca" | "pva"): Channel | undefined {
        const unresolvedChannels = protocol === "ca" ? this.unresolvedCaChannelsByName : this.unresolvedPvaChannelsByName;
        return this.resolvedChannelsByName[`${protocol}://${name}`] ?? unresolvedChannels[name];
    }

    getChannelByClientID(clientID: number, protocol: "ca" | "pva"): Channel | undefined {
        const unresolvedChannels = protocol === "ca" ? this.unresolvedCaChannelsByClientID : this.unresolvedPvaChannelsByClientID;
        const channel = this.resolvedChannelsByClientID[clientID] ?? unresolvedChannels[clientID];
        return channel?.getProtocol() === protocol ? channel : undefined;
    }

    getResolvedChannelsByClientID() {
        return this.resolvedChannelsByClientID;
    }

    getResolvedChannelsByName() {
        return this.resolvedChannelsByName;
    }

    getUnresolvedCaChannelsByClientID() {
        return this.unresolvedCaChannelsByClientID;
    }

    getUnresolvedCaChannelsByName() {
        return this.unresolvedCaChannelsByName;
    }

    getUnresolvedPvaChannelsByClientID() {
        return this.unresolvedPvaChannelsByClientID;
    }

    getUnresolvedPvaChannelsByName() {
        return this.unresolvedPvaChannelsByName;
    }

    /**
     * Get network statistics for all UDP and TCP application layer data
     * 
     * They update **roughly** every second.
     */
    getNetworkStats() {
        return {
            udp: this.udpTransport.getNetworkStats(),
            tcp: this.tcpTransports.getNetworkStats(),
        };
    }
}
