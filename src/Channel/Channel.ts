import { Buffer } from "buffer";

import type { Context } from "../Context/Context";
import { CA_COMMANDS, CA_MINOR_PROTOCOL_REVISION, PVA_COMMANDS, PVA_ENDIAN } from "../Global/Constants";
import { encodePaddedString, generateCAHeader, GlobalMethods, isPowerOfTwo } from "../Global/GlobalMethods";
import { Promises } from "../Promises/Promises";
import { decodeData } from "../PvaData/DataDecoder";
import { encodeData } from "../PvaData/DataEncoder";
import { typeIndexEnum } from "../PvaData/PvaData_typeEncoding";
import { writeUInt32 } from "../PvaData/PvaMethods";
import { PvRequest } from "../PvaData/PvRequest";
import { reduceStructTypeWithBitSets } from "../PvaData/TypeDecoder";
import { TCPTransport } from "../TCPTransport/TCPTransport";
import { ChannelMonitor, ChannelMonitor_STATES } from "./ChannelMonitor";
import { Dbr } from "./Dbr";

// Seconds until a channel is searched again after its server refused or deleted it, as in libca (disconnectGovernorTimer.cpp).
// Without this pause, a server that answers the search but refuses the channel is asked several times per second.
export const REFUSED_CHANNEL_DELAY = 10;

// Seconds to wait until a PVA server has created a channel. A slow server needs some time for the channels of a large display.
const PVA_CREATION_TIMEOUT = 60;

// Seconds to wait for the type of a new PVA channel.
const PVA_TYPE_TIMEOUT = 10;

// server channel ID of a channel that does not exist on the server
export const NO_CHANNEL_SERVER_ID = 0xffffffff;

// Subcommands of PVA_PROTO_CHANNEL_GET and PVA_PROTO_CHANNEL_PUT
const PVA_INIT = 0x08;
const PVA_GET = 0x40;
const PVA_PUT = 0x00;

// a PV in a PVA search message
const type_searchedChannel = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "channel",
    fields: {
        searchInstanceID: { typeIndex: typeIndexEnum.integer_scalar_unsignedInt },
        channelName: { typeIndex: typeIndexEnum.string_scalar },
    },
};

// PVA_PROTO_CREATE_CHANNEL can create several channels, we use one message for each channel
const type_createdChannel = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "createChannelRequest",
    fields: {
        numberOfChannels: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        clientChannelID: { typeIndex: typeIndexEnum.integer_scalar_unsignedInt },
        channelName: { typeIndex: typeIndexEnum.string_scalar },
    }
};

export type type_dbr_value = number | number[] | string | string[];

type Primitive = number | number[] | bigint | bigint[] | string | string[] | boolean | boolean[];
export interface PvaRecord {
    [key: string]: Primitive | PvaRecord;
}
export type type_pva_value = PvaRecord | Primitive;

export enum PVA_STATUS_TYPE {
    OK,
    WARNING,
    ERROR,
    FATAL,
    OKOK = 0xff,
}

export type type_pva_status = {
    type: PVA_STATUS_TYPE,
    message?: string,
    callTree?: string,
}

export type type_dbrData_value = {
    value: type_dbr_value;
}

export type type_dbr_meta_all = {
    // STS, TIME, GR, and CTRL
    status: CA_ALARM_STATUS,
    severity: CA_ALARM_SEVRITY,
    // TIME
    secondsSinceEpoch: number,
    nanoSeconds: number,
    // GR and CTRL numbered type PV (CHAR, INT, SHORT, LONG, FLOAT, and DOUBLE)
    units: string,
    // GR_FLOAT, GR_DOUBLE, CTRL_FLOAT and CTRL_DOULBE
    padding: number,
    precision: number,
    // GR and CTRL numbered type PV
    upper_display_limit: number,
    lower_display_limit: number,
    upper_alarm_limit: number,
    upper_warning_limit: number,
    lower_warning_limit: number,
    lower_alarm_limit: number,
    // CTRL numbered type PV
    upper_ctrl_limit: number,
    lower_ctrl_limit: number,
    // GR_ENUM and CTRL_ENUM
    number_of_string_used: number,
    strings: string[],
};

export type type_dbr_meta = Partial<type_dbr_meta_all>;

export type type_dbrData = type_dbrData_value & type_dbr_meta;

export enum Channel_STATES {
    UNRESOLVED,
    SEARCHING, // after first CA_PROTO_SEARCH sent
    RESOLVED, // after CA_PROTO_SEARCH reply
    CREATED, // after CA_PROTO_CREATE_CHAN, registered to CA server
    DISCONNECTED, // destroyed softly, or unexpected disconnection, recoverable
    RECREATING, // after the channel destroyed softly, it automatically starts to recreate
    DESTROYED, // cannot be recovered at all
    FAILED, // any other
}

export enum Channel_ACCESS_RIGHTS {
    NOT_AVAILABLE = -1,
    NO_ACCESS = 0,
    READ_ONLY,
    WRITE_ONLY,
    READ_WRITE,
}

export enum CA_ALARM_SEVRITY {
    NO_ALARM,
    MINOR,
    MAJOR,
    INVALID,
}

export enum CA_ALARM_STATUS {
    NO_ALARM,
    READ,
    WRITE,
    HIHI,
    HIGH,
    LOLO,
    LOW,
    STATE,
    COS,
    COMM,
    TIMEOUT,
    HWLIMIT,
    CALC,
    SCAN,
    LINK,
    SOFT,
    BAD_SUB,
    UDF,
    DISABLE,
    SIMM,
    READ_ACCESS,
    WRITE_ACCESS,
}

// basic types: 1, 2, 4, 8
export enum ChannelMonitor_MASKS {
    DBE_VALUE = 1, // 0001
    DBE_LOG = 2, // 0010
    // DBE_VALUE_and_DBE_LOG = 3, // 0011
    DBE_ALARM = 4, // 0100
    // DBE_VALUE_and_DBE_ALARM = 5, // 0101
    // DBE_LOG_and_DBE_ALARM = 6, // 0110
    // DBE_VALUE_and_DBE_LOG_and_DBE_ALARM = 7, // 0111
    DBE_PROPERTY = 8, // 1000
    // DBE_VALUE_and_DBE_PROPERTY = 9, // 1001
    // DBE_LOG_and_DBE_PROPERTY = 10, // 1010
    // DBE_VALUE_and_DBE_LOG_and_DBE_PROPERTY = 11, // 1011
    // DBE_ALARM_and_DBE_PROPERTY = 12, // 1100
    // DBE_VALUE_and_DBE_ALARM_and_DBE_PROPERTY = 13, // 1101
    // DBE_LOG_and_DBE_ALARM_and_DBE_PROPERTY = 14, // 1110
    // DBE_VALUE_and_DBE_LOG_and_DBE_ALARM_and_DBE_PROPERTY = 15, // 1111
}

export enum Channel_DBR_TYPES {
    NOT_AVAILABLE = -1,
    DBR_STRING = 0,
    DBR_INT = 1,
    DBR_SHORT = 1,
    DBR_FLOAT,
    DBR_ENUM,
    DBR_CHAR,
    DBR_LONG,
    DBR_DOUBLE,
    DBR_STS_STRING,
    DBR_STS_INT = 8,
    DBR_STS_SHORT = 8,
    DBR_STS_FLOAT,
    DBR_STS_ENUM,
    DBR_STS_CHAR,
    DBR_STS_LONG,
    DBR_STS_DOUBLE,
    DBR_TIME_STRING,
    DBR_TIME_INT = 15,
    DBR_TIME_SHORT = 15,
    DBR_TIME_FLOAT,
    DBR_TIME_ENUM,
    DBR_TIME_CHAR,
    DBR_TIME_LONG,
    DBR_TIME_DOUBLE,
    DBR_GR_STRING,
    DBR_GR_INT = 22,
    DBR_GR_SHORT = 22,
    DBR_GR_FLOAT,
    DBR_GR_ENUM,
    DBR_GR_CHAR,
    DBR_GR_LONG,
    DBR_GR_DOUBLE,
    DBR_CTRL_STRING,
    DBR_CTRL_INT = 29,
    DBR_CTRL_SHORT = 29,
    DBR_CTRL_FLOAT,
    DBR_CTRL_ENUM,
    DBR_CTRL_CHAR,
    DBR_CTRL_LONG,
    DBR_CTRL_DOUBLE,
    DBR_PUT_ACKT,
    DBR_PUT_ACKS,
    DBR_STSACK_STRING,
    DBR_CLASS_NAME,
}

export class Channel {

    // channel
    private readonly name: string;
    private readonly protocol: "ca" | "pva";
    private readonly channelClientID: number;
    private channelServerID: number = NO_CHANNEL_SERVER_ID;
    private readonly serverSchedulingPriority: number; // this is at TCPTransport level
    private accessRight: Channel_ACCESS_RIGHTS = Channel_ACCESS_RIGHTS.NOT_AVAILABLE;
    private state: Channel_STATES = Channel_STATES.UNRESOLVED;
    // the running connection attempts, shared by everybody who waits for this channel
    private connecting: Promise<boolean> | undefined = undefined;
    // server CA minor version, from 3 to 13, in the reply to the search
    private serverCaMinorVersion: number = -1;
    // ends when the values of the last putPva() are sent, or will not be sent
    private lastPut: Promise<void> = Promise.resolve();

    private readonly monitors: ChannelMonitor[] = [];

    private readonly context: Context;

    // the TCP transport associated with this channel
    // if there is no TCPTransport for this channel yet, create one after received CA_PROTO_SEARCH reply from IOC
    private tcpTransport: TCPTransport | undefined = undefined;

    // ca data
    private dbr: Dbr = new Dbr();
    // This is the intrinsic DBR type of the channel defined on IOC, from 0 to 6. The current data may have another type.
    // It is obtained only via CA_PROTO_CREATE_CHAN
    private dbrType: Channel_DBR_TYPES = Channel_DBR_TYPES.NOT_AVAILABLE;
    // This is the intrinsic value count of this channel defined on IOC. The current data may have another count.
    // It is obtained only via CA_PROTO_CREATE_CHAN
    private valueCount: number = -1;

    // pva data
    private pvaType: any = undefined;

    // search
    private readonly searchMessage: Buffer;
    private searchCounter: number = 0;
    private readonly searchCounterMax: number;
    private readonly searchCounterMaxP2: number;

    // asynchronous
    private readonly promises: Promises = new Promises();

    // callbacks
    // a working connection of this channel is lost, the channel searches again
    destroySoftCallback: (() => void) = () => { };
    destroyHardCallback: (() => void) = () => { };
    // the server changes the access right while the channel is connected
    accessRightCallback: (() => void) = () => { };

    constructor(context: Context, name: string, protocol: "pva" | "ca", serverSchedulingPriority: number) {
        // it is often given to a timer or an event without its object
        this.destroyHard = this.destroyHard.bind(this);
        // no change upon reconnecting
        this.context = context;
        this.name = name;
        this.protocol = protocol;
        this.serverSchedulingPriority = serverSchedulingPriority;
        this.channelClientID = context.obtainChannelClientID();
        this.searchMessage = this.createSearchMessage();

        const maxPeriod = context.getEnv(protocol === "pva" ? "EPICS_PVA_MAX_SEARCH_PERIOD" : "EPICS_CA_MAX_SEARCH_PERIOD");
        this.searchCounterMax = Math.max(1, Math.round(maxPeriod / this.getMinSearchPeriod()));
        this.searchCounterMaxP2 = 2 ** Math.floor(Math.log2(this.searchCounterMax * 2));
    }

    // ---------------------- connection ----------------------------

    /**
     * Connect this channel, and start over after every failure until the server has created it.
     * 
     * There is one loop per channel: whoever needs the channel in the meantime waits for the same Promise,
     * and a connection that is lost on the way does not start another loop.
     * 
     * @returns {Promise<boolean>} true when the channel is created, false when it is destroyed. It never rejects.
     */
    connect(): Promise<boolean> {
        if (this.connecting === undefined) {
            if (this.state === Channel_STATES.CREATED) {
                return Promise.resolve(true);
            }
            this.connecting = this.connectUntilCreated().finally(() => { this.connecting = undefined; });
        }
        return this.connecting;
    }

    private async connectUntilCreated(): Promise<boolean> {
        while (this.getState() !== Channel_STATES.DESTROYED) {
            try {
                await this.connectOnce();
                for (const monitor of this.monitors) {
                    void monitor.resubscribe();
                }
                return true;
            } catch (e) {
                GlobalMethods.debugLog(`Channel ${this.name} is not connected:`, e);
                // A lost connection has already sent the channel back to the search. This is for all other failures.
                this.destroy("soft", REFUSED_CHANNEL_DELAY);
            }
        }
        return false;
    }

    /**
     * One attempt to connect this channel.
     * 
     * (1) search the PV, wait for the reply. Channel state: --> SEARCHING --> RESOLVED
     * 
     * (2) create the TCPTransport if necessary and connect it. The channel joins the TCPTransport before the 
     *     connection is made: a refused connection must find the channels that wait for it, and a TCPTransport 
     *     whose last channel is closed meanwhile must be closed, too.
     * 
     * (3) handshake with the server. For older CA servers (version <= 11), CA_PROTO_CREATE_CHAN must be sent together 
     *     with the handshake messages, so CA does not wait here.
     * 
     * (4) create the channel on the server. Channel state: --> CREATED
     * 
     * (5) for PVA, ask for the type of the PV. A server may refuse this or not reply, the channel works without it.
     * 
     * @throws when the channel is lost, refused or destroyed at any step
     */
    private async connectOnce() {
        // (1)
        const { serverAddress, serverTcpPort } = await this.searchPv();

        // (2)
        const tcpTransport = this.createTcpTransport(serverAddress, serverTcpPort);
        tcpTransport.associateChannel(this);
        await tcpTransport.connectSocket();

        // (3)
        const handShake = tcpTransport.handShakeWithIoc();
        if (this.protocol === "pva") {
            await handShake;
        } else {
            // when it fails, the TCPTransport is destroyed and the next step ends
            handShake.catch(() => { });
        }

        // (4)
        await this.createOnServer();

        // (5)
        await this.fetchPvaType();
        this.requireState(Channel_STATES.CREATED);
    }

    /**
     * End a connection attempt whose channel was lost or destroyed while it waited for a reply.
     */
    private requireState(state: Channel_STATES) {
        if (this.state !== state) {
            throw new Error(`Channel ${this.name} is ${this.getStateStr()} instead of ${Channel_STATES[state]}`);
        }
    }

    // ---------------------- search PV -----------------------------

    /**
     * Search this PV, i.e. send out CA_PROTO_SEARCH or PVA_PROTO_SEARCH_REQUEST in UDP and wait for the reply.
     * 
     * There may be several replies, e.g. from multiple IOCs. Only the first one is considered.
     * 
     * @returns the address of the server
     * 
     * @throws when the channel is destroyed before the reply arrives
     */
    private async searchPv(): Promise<{ serverAddress: string, serverTcpPort: number }> {
        if (this.state !== Channel_STATES.UNRESOLVED && this.state !== Channel_STATES.RECREATING) {
            throw new Error(`Channel search for ${this.name} interrupted: this channel is ${this.getStateStr()}`);
        }
        this.setState(Channel_STATES.SEARCHING);
        const reply = this.promises.append("SEARCH");
        // the UDPTransport searches all channels in this group
        this.moveToUnresolvedChannelsGroup();

        const { serverAddress, serverTcpPort, serverCaMinorVersion } = await reply;
        this.requireState(Channel_STATES.SEARCHING);
        this.setState(Channel_STATES.RESOLVED);
        this.serverCaMinorVersion = serverCaMinorVersion;
        this.moveToResolvedChannelsGroup();
        return { serverAddress, serverTcpPort };
    }

    /**
     * A server replied to the search.
     * 
     * @param {number} serverCaMinorVersion Only the CA reply contains a version
     */
    resolveSearch(serverAddress: string, serverTcpPort: number, serverCaMinorVersion: number = -1) {
        this.promises.resolve("SEARCH", { serverAddress, serverTcpPort, serverCaMinorVersion });
    }

    /**
     * Create the part of a search packet for this PV. For CA it is a complete message.
     */
    private createSearchMessage(): Buffer {
        if (this.protocol === "ca") {
            const payload = encodePaddedString(this.name);
            const header = generateCAHeader(
                CA_COMMANDS.CA_PROTO_SEARCH, // 0x06
                payload.length, // padded size of channel name
                0x05, // DONT_REPLY 
                CA_MINOR_PROTOCOL_REVISION, // version number
                this.channelClientID, // search ID, the channel client ID is used for simplicity
                this.channelClientID // duplicate of search ID
            );
            return Buffer.concat([header, payload]);
        } else {
            // this is a UDP message, we can select our own endian
            return encodeData(type_searchedChannel, { searchInstanceID: this.channelClientID, channelName: this.name }, PVA_ENDIAN);
        }
    }

    getSearchMessage(): Buffer {
        return this.searchMessage;
    }

    private getMinSearchPeriod(): number {
        return this.context.getEnv(this.protocol === "pva" ? "EPICS_PVA_MIN_SEARCH_PERIOD" : "EPICS_CA_MIN_SEARCH_PERIOD");
    }

    /**
     * It is invoked every clock tick of search in UDPTransport.
     * 
     * @returns true if this channel must be searched now. The time between the searches is doubled each time until 
     * it reaches the maximum.
     */
    doSearchPV(): boolean {
        // must be in SEARCHING state
        if (this.state !== Channel_STATES.SEARCHING) {
            return false;
        }

        this.searchCounter++;
        // it is negative during a delay
        if (this.searchCounter <= this.searchCounterMaxP2) {
            return isPowerOfTwo(this.searchCounter);
        }
        return (this.searchCounter - this.searchCounterMaxP2) % this.searchCounterMax === 0;
    }

    /**
     * Restart the search from its highest rate, after a delay in second.
     */
    private delaySearch(delay: number) {
        this.searchCounter = -Math.round(delay / this.getMinSearchPeriod());
    }

    /**
     * Restart the search from its highest rate, unless the channel waits for the end of a delay.
     */
    boostSearch() {
        if (this.searchCounter > 0) {
            this.searchCounter = 0;
        }
    }

    // ------------------------- TCP transport --------------------------------

    /**
     * Get the TCPTransport object for a server, create it if necessary.
     */
    private createTcpTransport(serverAddress: string, serverTcpPort: number): TCPTransport {
        const key = `${serverAddress}:${serverTcpPort}:${this.serverSchedulingPriority}`;
        return this.context.getTcpTransports().getTCPTransport(key) ??
            new TCPTransport(this.context, serverTcpPort, serverAddress, this.serverSchedulingPriority, this.protocol);
    }

    /**
     * Send out CA_PROTO_CREATE_CHAN or PVA_PROTO_CREATE_CHANNEL and wait for the reply.
     * 
     * @throws when the channel is not RESOLVED, or is lost or refused before the reply arrives
     */
    private async createOnServer() {
        this.requireState(Channel_STATES.RESOLVED);
        const reply = this.promises.append("CREATE_CHANNEL", true, this.protocol === "pva" ? PVA_CREATION_TIMEOUT : undefined);
        if (this.protocol === "ca") {
            const payload = encodePaddedString(this.name);
            this.requireTcpTransport().send(Buffer.concat([
                generateCAHeader(CA_COMMANDS.CA_PROTO_CREATE_CHAN, payload.length, 0, 0, this.channelClientID, CA_MINOR_PROTOCOL_REVISION),
                payload,
            ]));
        } else {
            const tcpTransport = this.requireTcpTransport();
            tcpTransport.sendPvaMessage(PVA_COMMANDS.PVA_PROTO_CREATE_CHANNEL, encodeData(type_createdChannel, {
                numberOfChannels: 1,
                clientChannelID: this.channelClientID,
                channelName: this.name,
            }, tcpTransport.getEndian()));
        }
        await reply;
        this.requireState(Channel_STATES.RESOLVED);
        this.setState(Channel_STATES.CREATED);
    }

    /**
     * @throws when the channel is not connected
     */
    requireTcpTransport(): TCPTransport {
        if (this.tcpTransport === undefined) {
            throw new Error(`No TCPTransport for channel ${this.name}`);
        }
        return this.tcpTransport;
    }

    /**
     * Send a PVA message for one operation of this channel. All of them start with the server's channel ID and the ID of
     * the operation.
     * 
     * @throws when the channel is not connected
     */
    sendPvaRequest(command: PVA_COMMANDS, requestID: number, ...payload: Buffer[]) {
        const tcpTransport = this.requireTcpTransport();
        const ids = Buffer.alloc(8);
        writeUInt32(this.channelServerID, ids, 0, tcpTransport.getEndian());
        writeUInt32(requestID, ids, 4, tcpTransport.getEndian());
        tcpTransport.sendPvaMessage(command, ids, ...payload);
    }

    // ------------------------------- monitor --------------------------

    /**
     * Create a ChannelMonitor and subscribe it, see ChannelMonitor.subscribe(). It is for CA only.
     * 
     * The monitor is subscribed again whenever the channel is connected again.
     * 
     * @param {number | undefined} subscribeTimeout Time to wait for the first value in second, undefined means forever
     * 
     * @param {((monitor: ChannelMonitor) => void) | undefined} listener Whenever there is a new data arrival, call this listener
     * 
     * @param {Channel_DBR_TYPES} dbrType The desired DBR type that this monitor wants to get
     *                                    Default value is Channel.getDbrType_TIME(), which should have been known when we create the channel
     * 
     * @param {number} valueCount The desired number of values the channel monitor wants to get
     * 
     * @param {ChannelMonitor_MASKS} mask Mask for monitor update
     * 
     * @returns undefined if the channel is not connected, or the monitor is destroyed before the first value. The state of the 
     *          monitor is FAILED if the server refused it or the channel was lost.
     */
    async createMonitor(
        subscribeTimeout: number | undefined = undefined,
        listener: ((monitor: ChannelMonitor) => void) | undefined = undefined,
        dbrType: Channel_DBR_TYPES = this.getDbrType_TIME(),
        valueCount: number = this.getValueCount(),
        mask: ChannelMonitor_MASKS = ChannelMonitor_MASKS.DBE_VALUE | ChannelMonitor_MASKS.DBE_ALARM,
    ): Promise<ChannelMonitor | undefined> {
        if (!this.isReady("ca") || dbrType === Channel_DBR_TYPES.NOT_AVAILABLE) {
            return undefined;
        }
        const subscriptionId = this.context.getReadWriteIos().obtainAnId();
        return await this.subscribeNewMonitor(new ChannelMonitor(this, subscriptionId, dbrType, "", valueCount, listener, mask), subscribeTimeout);
    }

    /**
     * Create a ChannelMonitor and subscribe it, see ChannelMonitor.subscribe(). It is for PVA only.
     * 
     * The monitor is subscribed again whenever the channel is connected again.
     * 
     * @param {string} pvRequest The desired fields, e.g. "value.index". An empty string means all of them.
     *
     * @param onCreated gets the monitor before its first value, which may never come. So it can be destroyed meanwhile.
     *
     * @returns undefined if the channel is not connected, the server refuses the subscription, or the monitor is destroyed before
     *          the first value. The state of the monitor is FAILED if the channel was lost.
     */
    async createMonitorPva(
        subscribeTimeout: number | undefined = undefined,
        pvRequest: string = "",
        listener: ((monitor: ChannelMonitor) => void) | undefined = undefined,
        onCreated: ((monitor: ChannelMonitor) => void) | undefined = undefined,
    ): Promise<ChannelMonitor | undefined> {
        if (!this.isReady("pva")) {
            return undefined;
        }
        // A PVXS server closes the TCP connection, with all its channels, when it is asked to monitor an unknown field.
        if (!this.hasPvaField(pvRequest)) {
            GlobalMethods.errorLog(`Cannot monitor ${this.name}: it does not have the field ${pvRequest}`);
            return undefined;
        }
        // The server would wait for acknowledgments, which are not sent, and never send a value.
        if (/\bpipeline\s*=\s*(?!false\b)/.test(pvRequest)) {
            GlobalMethods.errorLog(`Cannot monitor ${this.name} with ${pvRequest}: the option "pipeline" is not supported`);
            return undefined;
        }
        const subscriptionId = this.context.getReadWriteIos().obtainAnId();
        const monitor = new ChannelMonitor(this, subscriptionId, Channel_DBR_TYPES.NOT_AVAILABLE, pvRequest, -1, listener);
        onCreated?.(monitor);
        return await this.subscribeNewMonitor(monitor, subscribeTimeout);
    }

    private async subscribeNewMonitor(monitor: ChannelMonitor, timeout: number | undefined): Promise<ChannelMonitor | undefined> {
        this.monitors.push(monitor);
        try {
            await monitor.subscribe(timeout);
        } catch (e) {
            GlobalMethods.debugLog(`Subscribing channel monitor ${this.name} failed.`, e);
            // If the channel was lost, the monitor is FAILED already. It is kept, and subscribed again when the channel is connected.
            if (this.protocol === "pva" && monitor.getState() === ChannelMonitor_STATES.SUBSCRIBING) {
                monitor.destroyHard();
            }
        }
        return monitor.getState() === ChannelMonitor_STATES.DESTROYED ? undefined : monitor;
    }

    /**
     * If the type of this channel has the field that a PV request asks for. True when this is not known.
     * 
     * Only the first level matters: servers skip an unknown field inside of a known one.
     */
    hasPvaField(pvRequest: string): boolean {
        const fields = this.pvaType?.["fields"];
        // a simple request, e.g. value.index
        if (fields === undefined || !/^\w+(\.\w+)*$/.test(pvRequest)) {
            return true;
        }
        return Object.hasOwn(fields, pvRequest.split(".")[0]);
    }

    removeMonitor(monitor: ChannelMonitor) {
        const index = this.monitors.indexOf(monitor);
        if (index !== -1) {
            this.monitors.splice(index, 1);
        }
    }

    // ---------------------- read and write ------------------------

    /**
     * If an operation of this protocol is possible now.
     */
    private isReady(protocol: "ca" | "pva"): boolean {
        if (this.protocol === protocol && this.state === Channel_STATES.CREATED) {
            return true;
        }
        GlobalMethods.debugLog(`${this.getUrl()} is ${this.getStateStr()}, this ${protocol} operation is not possible.`);
        return false;
    }

    /**
     * Read a CA channel.
     * 
     * @param {number | undefined} ioTimeout The timeout of the GET operation in unit of second. 
     *                                       If undefined, it never times out.
     * 
     * @param {Channel_DBR_TYPES} dbrType The desired DBR type.
     * 
     * @param {number} valueCount The desired number of values to get.
     * 
     * @returns {type_dbrData | undefined} type_dbrData contains the value of this channel 
     *                                     and the meta data of the specific requested data type, e.g. time stamp
     *                                     for DBR_TIME, alarm limits for DBR_GR
     *                                     returns undefined if failed to get data
     */
    async get(
        ioTimeout: number | undefined = undefined,
        dbrType: Channel_DBR_TYPES = this.getDbrType(),
        valueCount: number = this.getValueCount(),
    ): Promise<type_dbrData | undefined> {
        if (!this.isReady("ca")) {
            return undefined;
        }
        if (dbrType < Channel_DBR_TYPES.DBR_STRING || dbrType > Channel_DBR_TYPES.DBR_CTRL_DOUBLE) {
            GlobalMethods.debugLog(`Wrong DBR type ${dbrType}, should be from ${Channel_DBR_TYPES.DBR_STRING} to ${Channel_DBR_TYPES.DBR_CTRL_DOUBLE}`);
            return undefined;
        }

        try {
            return await this.context.getReadWriteIos().request(this, ioID => this.requireTcpTransport().send(
                generateCAHeader(CA_COMMANDS.CA_PROTO_READ_NOTIFY, 0, dbrType, Math.max(0, valueCount), this.channelServerID, ioID)
            ), ioTimeout, undefined, message => {
                this.dbr.decodeMessage(message);
                // this is a copy
                return this.getDbrData();
            });
        } catch (e) {
            GlobalMethods.debugLog(`Channel ${this.name} get() operation interrupted.`, e);
            return undefined;
        }
    }

    /**
     * Write to a CA channel.
     * 
     * No matter what the user's input value's type, always try to encode the value to this channel's base DBR type
     * 
     * @param {type_dbr_value} newValue The new value we want to send to the IOC
     * 
     * @param {number | undefined} ioTimeout timeout in unit of second, 
     *                             honored only when waitNotify is true
     *                             if a number, the wait time is finite, if undefined, never expires
     * 
     * @param {boolean} waitNotify if true, use CA_PROTO_WRITE_NOTIFY and wait for reply from IOC
     *                             if false, use CA_PROTO_WRITE and finish immediately. The server does not reply to it.
     * 
     * @returns {number | undefined} the ECA status code if waitNotify is true, the IO ID if it is false.
     *                               undefined if the value does not fit the channel, or the operation fails.
     */
    async put(
        newValue: type_dbr_value,
        ioTimeout: number | undefined = undefined,
        waitNotify: boolean = false
    ): Promise<number | undefined> {
        const dbrType = this.getDbrType();
        if (!this.isReady("ca") || dbrType === Channel_DBR_TYPES.NOT_AVAILABLE) {
            return undefined;
        }
        if (this.requireTcpTransport().isCongested()) {
            GlobalMethods.debugLog(`Nothing is written to channel ${this.name}. The server does not read what is sent to it.`);
            return undefined;
        }

        const count = Array.isArray(newValue) ? newValue.length : 1;
        let payload: Buffer;
        try {
            if (count > this.valueCount) {
                throw new Error(`Value count [${count}] larger than channel's native value count [${this.valueCount}]`);
            }
            payload = Dbr.encodeBuffer(newValue, dbrType);
        } catch (e) {
            GlobalMethods.errorLog(`Nothing is written to channel ${this.name}. ${e}`);
            return undefined;
        }

        const command = waitNotify ? CA_COMMANDS.CA_PROTO_WRITE_NOTIFY : CA_COMMANDS.CA_PROTO_WRITE;
        const send = (ioID: number) => this.requireTcpTransport().send(
            Buffer.concat([generateCAHeader(command, payload.length, dbrType, count, this.channelServerID, ioID), payload])
        );
        const ios = this.context.getReadWriteIos();
        try {
            if (waitNotify) {
                return await ios.request(this, send, ioTimeout);
            }
            const ioID = ios.obtainAnId();
            send(ioID);
            return ioID;
        } catch (e) {
            GlobalMethods.debugLog(`Channel ${this.name} put() operation interrupted.`, e);
            return undefined;
        }
    }

    /**
     * Read a PVA channel.
     * 
     * @param {number | undefined} ioTimeout Time to wait for each of the two replies in second, undefined means forever
     * 
     * @param {string} pvRequest The desired fields, e.g. "value.index". An empty string means all of them.
     * 
     * @returns undefined if it fails
     */
    async getPva(
        ioTimeout: number | undefined = undefined,
        pvRequest: string = "",
    ): Promise<type_pva_value | undefined> {
        if (!this.isReady("pva")) {
            return undefined;
        }
        const tcpTransport = this.requireTcpTransport();
        const ios = this.context.getReadWriteIos();
        const ioID = ios.obtainAnId();
        try {
            // the type of the requested fields
            const type = await ios.request(this, () => this.sendPvaRequest(
                PVA_COMMANDS.PVA_PROTO_CHANNEL_GET, ioID, Buffer.from([PVA_INIT]), PvRequest.encodePvRequest(pvRequest, tcpTransport.getEndian())
            ), ioTimeout, ioID);
            return await ios.request(
                this,
                () => this.sendPvaRequest(PVA_COMMANDS.PVA_PROTO_CHANNEL_GET, ioID, Buffer.from([PVA_GET])),
                ioTimeout,
                ioID,
                ({ changedBitSets, message, offset, endian }) => decodeData(reduceStructTypeWithBitSets(type, changedBitSets), message, offset, endian),
            );
        } catch (e) {
            GlobalMethods.debugLog(`Channel ${this.name} get() operation interrupted.`, e);
            return undefined;
        } finally {
            this.releasePvaRequest(ioID, tcpTransport);
        }
    }

    /**
     * PUT one or multiple PVA values
     * 
     * @param {string} pvRequest The fields that are written, e.g. "value.index"
     * 
     * @param {type_pva_value[]} newValues Array of new values
     * 
     * The values of several calls are sent in the order of these calls. A call does not wait until the server has finished the one
     * before.
     *
     * @param {number | undefined} ioTimeout Time to wait for the reply to the values in second, undefined means forever
     *
     * @param {number | undefined} typeTimeout Time to wait for the type of the fields. After that the values are not sent.
     */
    async putPva(
        pvRequest: string = "value",
        newValues: type_pva_value[],
        ioTimeout: number | undefined = undefined,
        typeTimeout: number | undefined = ioTimeout,
    ): Promise<type_pva_status> {
        if (!this.isReady("pva")) {
            return { type: PVA_STATUS_TYPE.ERROR, message: `${this.getUrl()} is ${this.getStateStr()}, cannot putPva()`, callTree: "" };
        }
        const tcpTransport = this.requireTcpTransport();
        if (tcpTransport.isCongested()) {
            return { type: PVA_STATUS_TYPE.ERROR, message: "the server does not read what is sent to it", callTree: "" };
        }
        const ios = this.context.getReadWriteIos();
        const ioID = ios.obtainAnId();
        const previousPut = this.lastPut;
        const { promise: isSent, resolve: finishSending } = Promise.withResolvers<void>();
        this.lastPut = isSent;
        try {
            // The server decodes the values with this type, it may be different from the full type of the channel.
            const type = await ios.request(this, () => this.sendPvaRequest(
                PVA_COMMANDS.PVA_PROTO_CHANNEL_PUT, ioID, Buffer.from([PVA_INIT]), PvRequest.encodePvRequest(pvRequest, tcpTransport.getEndian())
            ), typeTimeout, ioID);
            await previousPut;
            const reply = ios.request(this, () => this.sendPvaRequest(
                PVA_COMMANDS.PVA_PROTO_CHANNEL_PUT, ioID, Buffer.from([PVA_PUT]),
                PvRequest.encodePvRequestDataWithValue(pvRequest, type, newValues, tcpTransport.getEndian())
            ), ioTimeout, ioID);
            finishSending();
            return await reply;
        } catch (e: any) {
            GlobalMethods.debugLog(e);
            // the server may have refused it with a status
            return e["type"] !== undefined ? e : { type: PVA_STATUS_TYPE.ERROR, message: `${e}`, callTree: "" };
        } finally {
            finishSending();
            this.releasePvaRequest(ioID, tcpTransport);
        }
    }

    /**
     * Finish a GET or PUT operation, whether it succeeded, failed or timed out.
     * 
     * The server keeps every operation, about 1 kB, until it is told to destroy it or the channel is closed.
     * There is no reply from server.
     */
    private releasePvaRequest(ioID: number, tcpTransport: TCPTransport) {
        // when the channel was lost meanwhile, the server has already destroyed the operation
        if (this.state === Channel_STATES.CREATED && this.tcpTransport === tcpTransport) {
            this.sendPvaRequest(PVA_COMMANDS.PVA_PROTO_DESTROY_REQUEST, ioID);
        }
    }

    /**
     * Get the data type of this channel. The IOC is asked only once per connection.
     * 
     * @param {string} fieldName if it is an empty string "", get all fields
     *                           ! an IOC always returns the full type regardless the input field name
     * 
     * @param {number} ioTimeout timeout of this IO in unit of second. A server that does not reply has to be asked again.
     *
     * @returns {Record<string, any> | undefined} The type of the data for this channel. undefined if cannot get the type.
     */
    async fetchPvaType(
        fieldName: string = "",
        ioTimeout: number = PVA_TYPE_TIMEOUT,
    ): Promise<any> {
        if (this.protocol !== "pva" || !this.isReady("pva")) {
            return undefined;
        }
        if (this.pvaType === undefined) {
            try {
                const name = encodeData({ typeIndex: typeIndexEnum.string_scalar }, fieldName, this.requireTcpTransport().getEndian());
                const type = await this.context.getReadWriteIos().request(this,
                    ioID => this.sendPvaRequest(PVA_COMMANDS.PVA_PROTO_GET_INTROSPECTION_TYPE, ioID, name), ioTimeout);
                // The server may have closed the channel in the same packet, the PV can have another type when it returns.
                this.requireState(Channel_STATES.CREATED);
                this.pvaType = type;
            } catch (e) {
                GlobalMethods.debugLog(e);
            }
        }
        return this.pvaType;
    }

    // ---------------------- destroy ---------------------------

    /**
     * Soft destroy the channel.
     * 
     * Clean up all the asynchronous components. Detach with TCPTransport. Soft destroy all monitors.
     * 
     * This object and its ChannelMonitor objects are kept.
     * 
     * The channel is searched again, and the monitors are re-subscribed after it is connected.
     * It returns without waiting for this.
     * 
     * @param {number} delaySearch time in second before the channel is searched again
     */
    async destroySoft(delaySearch: number = 0) {
        this.destroy("soft", delaySearch);
    }

    async destroyHard() {
        this.destroy("hard");
    }

    /**
     * we can always destroy the channel, no matter at what state
     * 
     * (1) set new state
     * 
     * (2) send CA_PROTO_CLEAR_CHANNEL (CA) or PVA_PROTO_DESTROY_CHANNEL (PVA) to IOC, there is no need to wait for the reply.
     *     Then forget the server's channel ID. The next connection gives this channel a new one, and until then the old ID may 
     *     belong to another channel on the server.
     * 
     * (3) destroy all monitors
     * 
     * (4) forget the data and the type, they may be different after the IOC is restarted
     * 
     * (5) relocate this channel in Context's channels list
     * 
     * (6) clear all read/write IOs in Context, and reject all promises in Channel
     * 
     * (7) decouple with TCPTransport, it is destroyed if it has no channel left
     * 
     * (8) for soft destroy, connect again. If a connection attempt is already running, it starts over by itself.
     * 
     * (9) run callback function. It is the last step, so that the callback can already wait for the new connection.
     */
    private destroy(option: "soft" | "hard", delaySearch: number = 0) {
        // (1)
        const previousState = this.state;
        if (previousState === Channel_STATES.DESTROYED) {
            return;
        }
        if (option === "soft" && (previousState === Channel_STATES.DISCONNECTED || previousState === Channel_STATES.RECREATING)) {
            // already soft destroyed
            return;
        }
        this.setState(option === "soft" ? Channel_STATES.DISCONNECTED : Channel_STATES.DESTROYED);

        // (2)
        const tcpTransport = this.tcpTransport;
        if (this.channelServerID !== NO_CHANNEL_SERVER_ID) {
            if (this.protocol === "pva") {
                tcpTransport?.send_PVA_PROTO_DESTROY_CHANNEL(this.channelServerID, this.channelClientID);
            } else {
                tcpTransport?.send_CA_PROTO_CLEAR_CHANNEL(this.channelServerID, this.channelClientID);
            }
            this.channelServerID = NO_CHANNEL_SERVER_ID;
        }

        // (3)
        // a hard destroyed monitor removes itself from the list
        for (const monitor of [...this.monitors]) {
            if (option === "soft") {
                monitor.destroySoft();
            } else {
                monitor.destroyHard();
            }
        }

        // (4)
        this.dbr = new Dbr();
        this.pvaType = undefined;

        // (5)
        if (option === "hard") {
            this.removeFromChannelsGroups();
        } else {
            this.moveToUnresolvedChannelsGroup();
        }

        // (6)
        this.context.getReadWriteIos().rejectChannelIos(this);
        this.promises.rejectAll(`Channel ${this.name} destroyed ${option}`);

        // (7)
        this.tcpTransport = undefined;
        tcpTransport?.removeChannel(this.name);

        // (8)
        if (option === "soft") {
            this.setState(Channel_STATES.RECREATING);
            this.delaySearch(delaySearch);
            void this.connect();
        }

        // (9)
        // A connection attempt that fails is not a loss, nobody was told that the channel was connected.
        try {
            if (option === "hard") {
                this.destroyHardCallback();
            } else if (previousState === Channel_STATES.CREATED) {
                this.destroySoftCallback();
            }
        } catch (e) {
            GlobalMethods.errorLog(e);
        }

        GlobalMethods.debugLog(`Channel "${this.name}" destroyed ${option}ly.`);
    }

    // ------------------ lists of channels in Context --------------

    private getUnresolvedChannelsGroups() {
        const context = this.context;
        if (this.protocol === "ca") {
            return { byName: context.getUnresolvedCaChannelsByName(), byClientID: context.getUnresolvedCaChannelsByClientID() };
        } else {
            return { byName: context.getUnresolvedPvaChannelsByName(), byClientID: context.getUnresolvedPvaChannelsByClientID() };
        }
    }

    private removeFromChannelsGroups() {
        const unresolved = this.getUnresolvedChannelsGroups();
        delete unresolved.byName[this.name];
        delete unresolved.byClientID[this.channelClientID];
        delete this.context.getResolvedChannelsByName()[this.getUrl()];
        delete this.context.getResolvedChannelsByClientID()[this.channelClientID];
    }

    private moveToUnresolvedChannelsGroup() {
        this.removeFromChannelsGroups();
        const unresolved = this.getUnresolvedChannelsGroups();
        unresolved.byName[this.name] = this;
        unresolved.byClientID[this.channelClientID] = this;
    }

    private moveToResolvedChannelsGroup() {
        this.removeFromChannelsGroups();
        this.context.getResolvedChannelsByName()[this.getUrl()] = this;
        this.context.getResolvedChannelsByClientID()[this.channelClientID] = this;
    }

    // --------------------- setters and getters --------------------

    getName(): string {
        return this.name;
    }

    getProtocol(): "ca" | "pva" {
        return this.protocol;
    }

    /**
     * Name of this channel with the protocol, e.g. ca://PV. A CA and a PVA channel may have the same PV name.
     */
    getUrl(): string {
        return `${this.protocol}://${this.name}`;
    }

    getChannelClientID(): number {
        return this.channelClientID;
    }

    setChannelServerID(id: number) {
        this.channelServerID = id;
    }

    getChannelServerID(): number {
        return this.channelServerID;
    }

    getAccessRight(): Channel_ACCESS_RIGHTS {
        return this.accessRight;
    }

    setAccessRight(right: Channel_ACCESS_RIGHTS) {
        const changed = this.accessRight !== right;
        this.accessRight = right;
        // the server sends the first access right just before it reports the channel as created
        if (changed && this.state === Channel_STATES.CREATED) {
            this.accessRightCallback();
        }
    }

    getState(): Channel_STATES {
        return this.state;
    }

    getStateStr(): string {
        return Channel_STATES[this.state];
    }

    private setState(state: Channel_STATES) {
        this.state = state;
    }

    getPromises(): Promises {
        return this.promises;
    }

    getTcpTransport(): TCPTransport | undefined {
        return this.tcpTransport;
    }

    setTcpTransport(newTransport: TCPTransport | undefined) {
        this.tcpTransport = newTransport;
    }

    getMonitors(): readonly ChannelMonitor[] {
        return this.monitors;
    }

    /**
     * The minor version of the CA server, -1 if it is not known. The reply to the search may come from a name server with another one.
     */
    getServerCaMinorVersion(): number {
        return this.tcpTransport?.getServerCaMinorVersion() ?? this.serverCaMinorVersion;
    }

    // ---------------------------- ca data -------------------------

    /**
     * Get the object with the most recent CA data
     */
    getDbr(): Dbr {
        return this.dbr;
    }

    /**
     * Get a copy of the most recent meta data and value 
     */
    getDbrData(): type_dbrData {
        return { ...this.dbr.getMeta(), value: this.dbr.getValue() };
    }

    /**
     * Set the **intrinsic** channel DBR type which is defined on IOC.
     */
    setDbrType(newType: Channel_DBR_TYPES) {
        this.dbrType = newType;
    }

    /**
     * @returns {Channel_DBR_TYPES} The **base** **intrinsic** DBR type for the channel, i.e. value 0 to 6
     *                              If the channel is not defined, return NOT_AVAILABLE
     */
    getDbrType(): Channel_DBR_TYPES {
        return this.dbrType === Channel_DBR_TYPES.NOT_AVAILABLE ? Channel_DBR_TYPES.NOT_AVAILABLE : this.dbrType % 7;
    }

    /**
     * Same as getDbrType(), with alarm and time stamp
     */
    getDbrType_TIME(): Channel_DBR_TYPES {
        return this.dbrType === Channel_DBR_TYPES.NOT_AVAILABLE ? Channel_DBR_TYPES.NOT_AVAILABLE : 14 + this.getDbrType();
    }

    /**
     * Same as getDbrType(), with alarm, units, precision, limits and enum strings
     */
    getDbrType_CTRL(): Channel_DBR_TYPES {
        return this.dbrType === Channel_DBR_TYPES.NOT_AVAILABLE ? Channel_DBR_TYPES.NOT_AVAILABLE : 28 + this.getDbrType();
    }

    /**
     * Get intrinsic value count of this channel as defined on IOC
     */
    getValueCount(): number {
        return this.valueCount;
    }

    /**
     * Set the intrinsic value count of this channel
     */
    setValueCount(newCount: number) {
        this.valueCount = newCount;
    }

    // ---------------------------- pva data ------------------------

    /**
     * Type of this PVA channel, undefined if it is not known
     */
    getPvaType() {
        return this.pvaType;
    }
}
