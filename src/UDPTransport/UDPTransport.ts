import { Buffer } from "buffer";
import { createSocket, type RemoteInfo, type Socket } from "dgram";
import { networkInterfaces } from "os";

import { Beacon } from "../Beacon/Beacon";
import type { Channel } from "../Channel/Channel";
import type { Context } from "../Context/Context";
import { CA_COMMANDS, CA_MINOR_PROTOCOL_REVISION, CA_MSG_HEADER_SIZE, PVA_COMMANDS, PVA_ENDIAN, PVA_MSG_HEADER_SIZE } from "../Global/Constants";
import {
    generateCAHeader, generatePvaMessage, GlobalMethods, ipInt2String, ipv4ToIpv6HexArray, ipv6NumberArrayToString,
    printMsg, PVA_MAGIC, readCaHeader, readPvaCommand, readPvaEndian, splitCaMessage, splitPvaMessage,
} from "../Global/GlobalMethods";
import { Intervals } from "../Intervals/Intervals";
import { NetworkStats } from "../NetworkStats/NetworkStats";
import { Promises } from "../Promises/Promises";
import { decodeData } from "../PvaData/DataDecoder";
import { encodeData } from "../PvaData/DataEncoder";
import { SIZE_TYPE, typeIndexEnum } from "../PvaData/PvaData_typeEncoding";
import { Timeouts } from "../Timeouts/Timeouts";
import { SearchAddresses, type_destination, type_search_address } from "./SearchAddresses";

export enum UDPTransportState {
    NOT_INITIALIZED, // initial state
    INITIALIZING, // before socket binds to a port
    INITIALIZED, // socket successfully bound to a port
    DESTROYED, // destroyed with Context
}

// Seconds until the record of a silent PVA server is removed: twice the longest beacon period of a PVXS server.
const PVA_BEACON_TIMEOUT = 360;

// The local multicast group of the PVA programs on one computer, see forwardPvaSearch()
const PVA_LOCAL_MULTICAST_ADDRESS = "224.0.0.128";
const LOOPBACK_ADDRESS = "127.0.0.1";

// Flag of a PVA search message that is sent to one computer
const PVA_SEARCH_UNICAST = 0x80;
const PVA_SEARCH_FLAGS_OFFSET = PVA_MSG_HEADER_SIZE + 4;
const PVA_SEARCH_RESPONSE_ADDRESS_OFFSET = PVA_MSG_HEADER_SIZE + 8;

// the channels follow this structure
const type_pvaSearchRequest = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "searchRequest",
    fields: {
        searchSequenceID: { typeIndex: typeIndexEnum.integer_scalar_unsignedInt },
        flags: { typeIndex: typeIndexEnum.integer_scalar_unsignedByte },
        reserved: { typeIndex: typeIndexEnum.integer_fixedSizeArray_unsignedByte, size: 3 },
        responseAddress: { typeIndex: typeIndexEnum.integer_fixedSizeArray_unsignedByte, size: 16 },
        responsePort: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        protocols: { typeIndex: typeIndexEnum.string_variableSizeArray },
        numberOfChannels: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
    }
};
// size of this message without the channels, the only protocol is "tcp"
const PVA_SEARCH_REQUEST_SIZE = PVA_MSG_HEADER_SIZE + 4 + 1 + 3 + 16 + 2 + 5 + 2;

const type_pvaSearchResponse = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "searchResponse",
    fields: {
        guid: { typeIndex: typeIndexEnum.integer_fixedSizeArray_unsignedByte, size: 12 },
        searchSequenceID: { typeIndex: typeIndexEnum.integer_scalar_unsignedInt },
        serverAddress: { typeIndex: typeIndexEnum.integer_fixedSizeArray_unsignedByte, size: 16 },
        serverPort: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        protocol: { typeIndex: typeIndexEnum.string_scalar },
        found: { typeIndex: typeIndexEnum.boolean_scalar },
        searchInstanceIDs: { typeIndex: typeIndexEnum.integer_variableSizeArray_unsignedInt, sizeType: SIZE_TYPE.unsigned_short },
    }
};

const type_pvaBeacon = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "beaconMessage",
    fields: {
        guid: { typeIndex: typeIndexEnum.integer_fixedSizeArray_unsignedByte, size: 12 },
        flags: { typeIndex: typeIndexEnum.integer_scalar_unsignedByte },
        beaconSequenceId: { typeIndex: typeIndexEnum.integer_scalar_unsignedByte },
        changeCount: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        serverAddress: { typeIndex: typeIndexEnum.integer_fixedSizeArray_unsignedByte, size: 16 },
        serverPort: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        protocol: { typeIndex: typeIndexEnum.string_scalar },
        // the server status is here, it is not used
    }
};

/**
 * Bind a socket, to a free port if there is no port given.
 * 
 * A later error is only reported, e.g. the network may be down for a while. libca goes on, too (udpiiu.cpp, udpRecvThread::run).
 */
const bindSocket = (socket: Socket, port?: number): Promise<void> => new Promise((resolve, reject) => {
    let isBinding = true;
    socket.on("error", (e: Error) => {
        if (isBinding) {
            isBinding = false;
            reject(e);
        } else {
            GlobalMethods.errorLog("UDP socket error:", e);
        }
    });
    socket.once("close", () => reject(new Error("The UDP socket is closed")));
    socket.bind(port, () => {
        isBinding = false;
        resolve();
    });
});

/**
 * UDPTransport has 2 UDP sockets: 
 * 
 *  - one for general CA and PVA UDP messages, like CA/PVA name search, CA repeater communication
 * 
 *  - one dedicated to listening to the PVA beacon message
 */
export class UDPTransport {
    private readonly context: Context;
    private state: UDPTransportState = UDPTransportState.NOT_INITIALIZED;

    // dgram
    private readonly socket: Socket = createSocket({ type: "udp4", reuseAddr: true });
    private localPort: number = -1;
    private localAddress: string = "";
    private readonly pvaBeaconSocket: Socket = createSocket({ type: "udp4", reuseAddr: true });
    private pvaBeaconPort: number = -1;

    // PV search
    private readonly caSearchAddresses: SearchAddresses;
    private readonly pvaSearchAddresses: SearchAddresses;
    private pvaSearchSequenceId: number = 0;

    // The known servers. A server is identified by its address and TCP port, e.g. 10.0.0.1:5064
    private readonly caBeacons: Map<string, Beacon> = new Map();
    private readonly pvaBeacons: Map<string, { guid: string, changeCount: number }> = new Map();
    // when we started to listen to the beacons
    private readonly startTime: number = Date.now();

    // asynchronous
    private readonly intervals: Intervals = new Intervals();
    private readonly timeouts: Timeouts = new Timeouts();
    private readonly promises: Promises = new Promises();

    private readonly networkStats: NetworkStats = new NetworkStats();

    constructor(context: Context) {
        this.context = context;
        const restartSearch = () => context.beaconAnomalyCallback();
        this.caSearchAddresses = new SearchAddresses(
            context.getEnv("EPICS_CA_ADDR_LIST"),
            context.getEnv("EPICS_CA_AUTO_ADDR_LIST").toUpperCase() === "YES",
            context.getEnv("EPICS_CA_SERVER_PORT"),
            restartSearch,
        );
        this.pvaSearchAddresses = new SearchAddresses(
            context.getEnv("EPICS_PVA_ADDR_LIST"),
            context.getEnv("EPICS_PVA_AUTO_ADDR_LIST").toUpperCase() === "YES",
            context.getEnv("EPICS_PVA_BROADCAST_PORT"),
            restartSearch,
        );
    }

    // ------------------------ bind sockets ------------------------

    /**
     * Bind and start to listen to 2 UDP ports:
     * 
     * (1) a random UDP port for regular communication. This port is used for both CA and PVA. The CA/PVA client cannot run 
     *     without it.
     * 
     * (2) a UDP port for listening to PVA beacons from IOC. The port number is EPICS_PVA_BROADCAST_PORT (default 5076).
     *     The beacons only speed up the search. If their port is used by another program, we continue without them.
     * 
     * @throws when the first socket cannot be bound, or this UDPTransport is destroyed meanwhile
     */
    async open() {
        this.setState(UDPTransportState.INITIALIZING);
        const beaconPort = this.context.getEnv("EPICS_PVA_BROADCAST_PORT");
        const bindPvaBeaconSocket = async () => {
            try {
                await bindSocket(this.pvaBeaconSocket, beaconPort);
                this.pvaBeaconPort = this.pvaBeaconSocket.address().port;
            } catch (e) {
                if (this.getState() !== UDPTransportState.DESTROYED) {
                    GlobalMethods.errorLog(`Cannot receive PVA beacons on UDP port ${beaconPort}, continue without them. ${e}`);
                }
            }
        }
        this.socket.on("message", (msg: Buffer, info: RemoteInfo) => this.messageHandler(msg, info));
        this.pvaBeaconSocket.on("message", (msg: Buffer, info: RemoteInfo) => this.messageHandler(msg, info));

        await Promise.all([bindSocket(this.socket), bindPvaBeaconSocket()]);
        if (this.getState() !== UDPTransportState.INITIALIZING) {
            throw new Error("The UDP transport is destroyed");
        }
        this.socket.setBroadcast(true);
        this.localPort = this.socket.address().port;
        this.localAddress = this.socket.address().address;
        this.intervals.start("NETWORK_STATS", 1, () => this.networkStats.update());
        this.setState(UDPTransportState.INITIALIZED);
        GlobalMethods.infoLog("UDP transport successfully bound to port", this.localPort);
    }

    // ---------------------- message handlers ----------------------

    messageHandler(msg: Buffer, info: RemoteInfo) {
        // UDP message is simply a package, we assume a CA/PVA message is not splitted in to multiple network packets.
        // Several CA/PVA messages can be combined into one UDP packet.
        // We can use the first byte of a UDP packet to determine if it is for PVA or CA.
        // Any computer on the network can send us anything, e.g. an empty packet from a port scanner. An exception in here
        // would stop the whole program.
        const isPva = msg[0] === PVA_MAGIC;
        if (msg.length < (isPva ? PVA_MSG_HEADER_SIZE : CA_MSG_HEADER_SIZE)) {
            return;
        }
        try {
            // a packet may contain 1 or more commands
            const { messages } = isPva ? splitPvaMessage(msg) : splitCaMessage(msg);
            this.networkStats.countReceived(msg.length, messages.length);
            for (const message of messages) {
                printMsg(message, info, "Received UDP");
                if (isPva) {
                    this.handlePvaMessage(message, info);
                } else {
                    this.handleCaMessage(message, info);
                }
            }
        } catch (e) {
            GlobalMethods.errorLog(`Failed to process the UDP message from ${info.address}:${info.port}.`, e);
        }
    }

    private handlePvaMessage(message: Buffer, info: RemoteInfo) {
        const command = readPvaCommand(message, 0);
        if (command === PVA_COMMANDS.PVA_PROTO_SEARCH_RESPONSE) {
            this.handle_PVA_PROTO_SEARCH_RESPONSE(message, info);
        } else if (command === PVA_COMMANDS.PVA_PROTO_BEACON) {
            this.handle_PVA_PROTO_BEACON(message, info);
        } else if (command === PVA_COMMANDS.PVA_PROTO_SEARCH_REQUEST) {
            this.forwardPvaSearch(message, info);
        }
    }

    private handleCaMessage(message: Buffer, info: RemoteInfo) {
        const { command } = readCaHeader(message);
        if (command === CA_COMMANDS.CA_PROTO_RSRV_IS_UP) {
            this.handle_CA_PROTO_RSRV_IS_UP(message);
        } else if (command === CA_COMMANDS.CA_REPEATER_CONFIRM) {
            GlobalMethods.infoLog("UDPTransport registered to CARepeater");
            this.promises.resolve("CA_REPEATER_CONFIRM", "");
        } else if (command === CA_COMMANDS.CA_PROTO_SEARCH) {
            this.handle_CA_PROTO_SEARCH(message, info);
        }
    }

    /**
     * Get the address of a PVA server from its search response or beacon.
     * 
     * A server that listens to all network interfaces sends the wildcard address, i.e. 0.0.0.0 or ::. All PVXS servers do.
     * Then the server is where the message came from.
     */
    private getPvaServerAddress(addressBytes: number[], info: RemoteInfo): string {
        const isMappedIpv4 = addressBytes[10] === 0xff && addressBytes[11] === 0xff;
        const isWildcard = addressBytes.every((byte, index) => byte === 0 || (isMappedIpv4 && (index === 10 || index === 11)));
        return isWildcard ? info.address : ipv6NumberArrayToString(addressBytes);
    }

    /**
     * It is an anomaly when
     * (1) a new IOC comes up
     * (2) the guid of an IOC is changed, it means the IOC is rebooted
     * (3) the changeCount of an IOC is changed, it means the channes on the IOC is changed
     */
    private handle_PVA_PROTO_BEACON(message: Buffer, info: RemoteInfo) {
        const data = decodeData(type_pvaBeacon, message, PVA_MSG_HEADER_SIZE, readPvaEndian(message, 0));
        const guid = Buffer.from(data["guid"]).toString("hex");
        const changeCount: number = data["changeCount"];
        const server = `${this.getPvaServerAddress(data["serverAddress"], info)}:${data["serverPort"]}`;

        const beacon = this.pvaBeacons.get(server);
        this.pvaBeacons.set(server, { guid, changeCount });
        this.timeouts.start(`pva://${server}`, PVA_BEACON_TIMEOUT, () => this.pvaBeacons.delete(server));
        if (guid !== beacon?.guid || changeCount !== beacon.changeCount) {
            this.context.beaconAnomalyCallback();
        }
    }

    private handle_PVA_PROTO_SEARCH_RESPONSE(message: Buffer, info: RemoteInfo) {
        const data = decodeData(type_pvaSearchResponse, message, PVA_MSG_HEADER_SIZE, readPvaEndian(message, 0));
        if (data["found"] !== true || data["protocol"] !== "tcp") {
            return;
        }
        const serverAddress = this.getPvaServerAddress(data["serverAddress"], info);
        for (const channelClientID of data["searchInstanceIDs"]) {
            // undefined if the channel is found already
            this.context.getUnresolvedPvaChannelsByClientID()[channelClientID]?.resolveSearch(serverAddress, data["serverPort"]);
        }
    }

    /**
     * Forward a PVA search to the other PVA programs on this computer.
     * 
     * All PVA programs listen on the same port. A broadcast reaches all of them, but a message that is sent to the address of this
     * computer reaches only one. This one must forward it to the local multicast group, otherwise a server on this computer
     * cannot be found. The PVXS and pvAccessCPP libraries do the same (pvxs udp_collector.cpp).
     * 
     * The flag for unicast is cleared in the copy, so nobody forwards it again.
     */
    private forwardPvaSearch(message: Buffer, info: RemoteInfo) {
        const isComplete = message.length >= PVA_SEARCH_RESPONSE_ADDRESS_OFFSET + 16 + 2;
        if (!isComplete || (message[PVA_SEARCH_FLAGS_OFFSET] & PVA_SEARCH_UNICAST) === 0 || this.pvaBeaconPort === -1) {
            return;
        }
        const copy = Buffer.from(message);
        copy[PVA_SEARCH_FLAGS_OFFSET] &= ~PVA_SEARCH_UNICAST;

        // the receiver does not see the original sender
        const responseAddress = copy.subarray(PVA_SEARCH_RESPONSE_ADDRESS_OFFSET, PVA_SEARCH_RESPONSE_ADDRESS_OFFSET + 16);
        const clientAddress = this.getPvaServerAddress([...responseAddress], info);
        if (clientAddress === info.address) {
            responseAddress.set(ipv4ToIpv6HexArray(info.address));
        }

        // The receiver wants to know to which address the search was sent, a server may listen to only one of them. Node.js does
        // not tell this. A program on this computer sends from the same address, otherwise it is unknown.
        const isLocalClient = Object.values(networkInterfaces()).some(addresses => addresses?.some(({ address }) => address === info.address));
        const originTag = generatePvaMessage(PVA_COMMANDS.PVA_PROTO_ORIGIN_TAG, PVA_ENDIAN,
            Buffer.from(ipv4ToIpv6HexArray(isLocalClient ? info.address : "0.0.0.0")));

        const socket = this.pvaBeaconSocket;
        socket.setMulticastInterface(LOOPBACK_ADDRESS);
        socket.setMulticastTTL(1);
        socket.setMulticastLoopback(true);
        socket.send(Buffer.concat([originTag, copy]), this.pvaBeaconPort, PVA_LOCAL_MULTICAST_ADDRESS, (error: Error | null) => {
            if (error !== null) {
                GlobalMethods.errorLog("Failed to forward a PVA search on this computer:", error);
            }
        });
    }

    private handle_CA_PROTO_SEARCH(message: Buffer, info: RemoteInfo) {
        const { headerSize, payloadSize, dataType, parameter1, parameter2: channelClientID } = readCaHeader(message);

        // the minor version is not in the reply of a server before CA 4.1
        const serverCaMinorVersion = payloadSize >= 2 ? message.readUInt16BE(headerSize) : 0;
        const serverTcpPort = serverCaMinorVersion >= 5 ? dataType : this.context.getEnv("EPICS_CA_SERVER_PORT");
        // since CA 4.8, a name server can reply with the address of another server
        const hasServerAddress = serverCaMinorVersion >= 8 && parameter1 !== 0xffffffff;
        const serverAddress = hasServerAddress ? ipInt2String(parameter1) : info.address;

        // undefined if the channel is found already
        this.context.getUnresolvedCaChannelsByClientID()[channelClientID]?.resolveSearch(serverAddress, serverTcpPort, serverCaMinorVersion);
    }

    /**
     * CA server beacon. The CA repeater has filled in the address of the server.
     */
    private handle_CA_PROTO_RSRV_IS_UP(message: Buffer) {
        const { dataType: serverCaMinorVersion, dataCount, parameter1: beaconId, parameter2 } = readCaHeader(message);
        // an old server does not send its port
        const serverTcpPort = dataCount !== 0 ? dataCount : this.context.getEnv("EPICS_CA_SERVER_PORT");
        const server = `${ipInt2String(parameter2)}:${serverTcpPort}`;

        let beacon = this.caBeacons.get(server);
        if (beacon?.serverCaMinorVersion !== serverCaMinorVersion) {
            // the first beacon of this server, or another server took its place, which may not number its beacons
            beacon = new Beacon(serverCaMinorVersion, this.startTime);
            this.caBeacons.set(server, beacon);
        }
        this.timeouts.start(`ca://${server}`, this.context.getEnv("EPICS_CA_BEACON_TIMEOUT") * 2, () => this.caBeacons.delete(server));

        const { isAnomaly, networkChanged } = beacon.update(beaconId);
        if (isAnomaly) {
            this.context.beaconAnomalyCallback();
        }
        if (networkChanged) {
            // The IOC may be rebooted, but a late or lost beacon looks the same. So we do not disconnect, 
            // we only ask the server if it is still alive.
            for (const tcpTransport of this.context.getTcpTransports().getTCPTransportsByAddressAndPort(server)) {
                tcpTransport.checkServerIsAlive();
            }
        }
    }

    // ---------------------------- send ----------------------------

    /**
     * @param {Buffer} packet may contain more than one CA message
     */
    private send(packet: Buffer, destination: type_destination, numberOfMessages: number = 1) {
        printMsg(packet, destination, "Sending UDP");
        this.networkStats.countSent(packet.length, numberOfMessages);
        const onFinished = (error: Error | null) => {
            // the PVs are searched again and again, report a problem only once
            if (error !== null && !destination.hasFailed) {
                GlobalMethods.errorLog(`Error occured when sending UDP message to ${destination.ipAddress}:${destination.port}. ${error}`);
            }
            destination.hasFailed = error !== null;
        };
        try {
            this.socket.send(packet, destination.port, destination.ipAddress, onFinished);
        } catch (e) {
            onFinished(e as Error);
        }
    }

    // --------------------------- ca repeater ----------------------

    /**
     * Try to register to the CA repeater by periodically sending CA_REPEATER_REGISTER to 127.0.0.1:5065
     * It ends when we receive the CA_REPEATER_CONFIRM message.
     * 
     * It can be invoked again at any time, e.g. after a new CA repeater is started. This replaces a registration that is still
     * running.
     */
    async registerToCARepeater() {
        const message = generateCAHeader(CA_COMMANDS.CA_REPEATER_REGISTER, 0, 0, 0, 0, 0x7f000001); // 127.0.0.1
        const repeater: type_destination = {
            port: this.context.getEnv("EPICS_CA_REPEATER_PORT"),
            ipAddress: LOOPBACK_ADDRESS,
            isUnicast: true,
            hasFailed: false,
        };
        const confirmation = this.promises.append("CA_REPEATER_CONFIRM");
        this.intervals.start("register_to_CA_repeater", this.context.getEnv("EPICS_CA_REPEATER_REGISTER_TIMEOUT"),
            () => this.send(message, repeater));
        try {
            await confirmation;
        } catch (e) {
            // This registration was replaced by a new one, whose interval has the same name and must go on.
            // Or the UDPTransport is destroyed, which clears all intervals.
            GlobalMethods.debugLog(`Registration to CA Repeater stopped. ${e}`);
            return;
        }
        this.intervals.clear("register_to_CA_repeater");
    }

    // ---------------------- search PV -----------------------------

    /**
     * Periodically send out CA_PROTO_SEARCH and PVA_PROTO_SEARCH_REQUEST messages for all unresolved
     * CA and PVA channels.
     * 
     * The search request are combined into a few UDP packets.
     * 
     * It is invoked after the UDP socket binds to a port.
     */
    startToSearchBulkPVs() {
        this.intervals.start("CA_PROTO_SEARCH_bulk", this.context.getEnv("EPICS_CA_MIN_SEARCH_PERIOD"), () => this.searchCaChannels());
        this.intervals.start("PVA_PROTO_SEARCH_REQUEST_bulk", this.context.getEnv("EPICS_PVA_MIN_SEARCH_PERIOD"), () => this.searchPvaChannels());
    }

    /**
     * Each CA search packet starts with CA_PROTO_VERSION.
     */
    private searchCaChannels() {
        // also when no PV is searched in this cycle, it looks up the host names
        const destinations = this.caSearchAddresses.getDestinations();
        const versionMessage = generateCAHeader(CA_COMMANDS.CA_PROTO_VERSION, 0, 0, CA_MINOR_PROTOCOL_REVISION, 0, 0);
        for (const messages of this.collectSearchMessages(this.context.getUnresolvedCaChannelsByName(), versionMessage.length)) {
            const packet = Buffer.concat([versionMessage, ...messages]);
            for (const destination of destinations) {
                this.send(packet, destination, 1 + messages.length);
            }
        }
    }

    private searchPvaChannels() {
        const destinations = this.pvaSearchAddresses.getDestinations();
        for (const channels of this.collectSearchMessages(this.context.getUnresolvedPvaChannelsByName(), PVA_SEARCH_REQUEST_SIZE)) {
            this.pvaSearchSequenceId = (this.pvaSearchSequenceId + 1) >>> 0;
            const [broadcastPacket, unicastPacket] = [0, PVA_SEARCH_UNICAST].map(flags => {
                const request = encodeData(type_pvaSearchRequest, {
                    searchSequenceID: this.pvaSearchSequenceId,
                    flags: flags,
                    reserved: [0, 0, 0],
                    responseAddress: ipv4ToIpv6HexArray(this.localAddress), // should be 0.0.0.0
                    responsePort: this.localPort,
                    protocols: ["tcp"],
                    numberOfChannels: channels.length,
                }, PVA_ENDIAN);
                return generatePvaMessage(PVA_COMMANDS.PVA_PROTO_SEARCH_REQUEST, PVA_ENDIAN, request, ...channels);
            });
            for (const destination of destinations) {
                this.send(destination.isUnicast ? unicastPacket : broadcastPacket, destination);
            }
        }
    }

    /**
     * Collect the search messages of all channels that are searched in this cycle.
     * 
     * @param {number} headerSize Size of the other parts of the packet
     * 
     * @returns groups of messages, each of them fits in one packet
     */
    private collectSearchMessages(channels: Record<string, Channel>, headerSize: number): Buffer[][] {
        const maxSize = this.context.getEnv("EPICS_CA_MAX_UDP_BUFFER");
        const groups: Buffer[][] = [];
        let size = Infinity;
        for (const pvName in channels) {
            if (!channels[pvName].doSearchPV()) {
                continue;
            }
            const message = channels[pvName].getSearchMessage();
            if (size + message.length > maxSize) {
                groups.push([]);
                size = headerSize;
            }
            groups[groups.length - 1].push(message);
            size += message.length;
        }
        return groups;
    }

    // ----------------- destroy ------------------------------------

    /**
     * Destroy the UDPTransport. 
     * 
     * There is no such destroySoft() in here, the UDPTransport is part of Context, it is destroyed only when
     * Context is destroyed
     */
    destroyHard() {
        if (this.getState() === UDPTransportState.DESTROYED) {
            return;
        }
        GlobalMethods.infoLog(`Destroying UDPTransport ${this.localAddress}:${this.localPort}`);
        this.setState(UDPTransportState.DESTROYED);
        this.intervals.clearAll();
        this.timeouts.clearAll();
        this.caSearchAddresses.destroy();
        this.pvaSearchAddresses.destroy();
        this.caBeacons.clear();
        this.pvaBeacons.clear();
        this.socket.close();
        this.pvaBeaconSocket.close();
        this.promises.rejectAll("UDP transport is being destroyed");
    }

    // --------------------- getters --------------------------------

    getState(): UDPTransportState {
        return this.state;
    }

    private setState(newState: UDPTransportState) {
        this.state = newState;
    }

    getPvaBeaconPort(): number {
        return this.pvaBeaconPort;
    }

    getIntervals(): Intervals {
        return this.intervals;
    }

    /**
     * Get the record of a CA server
     * 
     * @param {string} server Address and TCP port, e.g. 10.0.0.1:5064
     */
    getCaBeacon(server: string): Beacon | undefined {
        return this.caBeacons.get(server);
    }

    getPromises(): Promises {
        return this.promises;
    }

    getCaBroadcastAddresses(): type_search_address[] {
        return this.caSearchAddresses.getAddresses();
    }

    setCaBroadcastAddresses(newAddresses: type_search_address[]) {
        this.caSearchAddresses.setAddresses(newAddresses);
    }

    getPvaBroadcastAddresses(): type_search_address[] {
        return this.pvaSearchAddresses.getAddresses();
    }

    setPvaBroadcastAddresses(newAddresses: type_search_address[]) {
        this.pvaSearchAddresses.setAddresses(newAddresses);
    }

    getNetworkStats() {
        return { port: this.localPort, state: this.state, ...this.networkStats.getLastSecond() };
    }
}
