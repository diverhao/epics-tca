import { Buffer } from "buffer";
import { Socket } from "net";
import { hostname, userInfo } from "os";

import { Channel, Channel_ACCESS_RIGHTS, Channel_STATES, NO_CHANNEL_SERVER_ID, PVA_STATUS_TYPE, REFUSED_CHANNEL_DELAY } from "../Channel/Channel";
import { ChannelMonitor, ChannelMonitor_STATES } from "../Channel/ChannelMonitor";
import type { Context } from "../Context/Context";
import { ECA, ECA_VALUES } from "../ECA/ECA";
import {
    CA_COMMANDS, CA_MINOR_PROTOCOL_REVISION, MAX_PAYLOAD_SIZE, PVA_COMMANDS, PVA_MESSAGE_SEGMENT_TYPE, PVA_MESSAGE_TYPE, PVA_MSG_HEADER_OFFSETS, PVA_MSG_HEADER_SIZE,
} from "../Global/Constants";
import {
    encodePaddedString, generateCAHeader, generatePvaMessage, GlobalMethods, printMsg, readCaHeader, readPvaCommand, readPvaEndian,
    readPvaMessageType, readPvaSegmentation, setPayloadSizeInPvaHeader, splitCaMessage, splitPvaMessage,
} from "../Global/GlobalMethods";
import { Intervals } from "../Intervals/Intervals";
import { NetworkStats } from "../NetworkStats/NetworkStats";
import { Promises } from "../Promises/Promises";
import { decodeBitSets, decodeData, decodeStatus, getDecodingDataNewOffset } from "../PvaData/DataDecoder";
import { encodeData } from "../PvaData/DataEncoder";
import { typeIndexEnum } from "../PvaData/PvaData_typeEncoding";
import { ENDIAN, NULL_SIZE, readUInt32, writeUInt32 } from "../PvaData/PvaMethods";
import { decodeType, isPvaTypeMissing, reduceStructTypeWithBitSets, setPvaTypesRegistry } from "../PvaData/TypeDecoder";
import { encodeType } from "../PvaData/TypeEncoder";
import { Timeouts } from "../Timeouts/Timeouts";
import { ReceiveBuffer } from "./ReceiveBuffer";

/**
 * The next state must be from the previous state
 */
export enum TCPTransport_STATES {
    NOT_CONNECTED, // initial condition
    CONNECTING, // connecting to the IOC tcp port
    CONNECTED, // connected to the IOC tcp port
    HANDSHAKING, // connected and handshaking with IOC
    GREETED, // handshaked with IOC: received access right message
    DESTROYED, // destroyed
}

// Seconds that a server has to reply to an echo message, CA_ECHO_TIMEOUT in caProto.h of EPICS base
const ECHO_TIMEOUT = 5;

// Seconds without any progress before the last data for a server is given up when the connection is closed
const CLOSING_TIMEOUT = 5;

// Bytes that may wait for a server before the next write to it is refused. A large array may still be written at once.
const MAX_UNSENT_BYTES = 16 * 1024 * 1024;

// Limits in second for the period of the PVA echo messages, as in PVXS (clientconn.cpp)
const MIN_PVA_ECHO_PERIOD = 1;
const MAX_PVA_ECHO_PERIOD = 15;

// Bits of the subcommand in a PVA message
const PVA_SUBCOMMAND_INIT = 0x08;
const PVA_SUBCOMMAND_LAST = 0x10;

const type_connectionValidation = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "connectionValidationRequest",
    fields: {
        serverreceiveBufferSize: { typeIndex: typeIndexEnum.integer_scalar_unsignedInt },
        serverIntrospectionRegistryMaxSize: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        authNZ: { typeIndex: typeIndexEnum.string_variableSizeArray },
    }
};

// the credentials follow, with their type
const type_connectionValidationResponse = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "connectionValidationResponse",
    fields: {
        clientReceiveBufferSize: { typeIndex: typeIndexEnum.integer_scalar_unsignedInt },
        clientIntrospectionRegistryMaxSize: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        connectionQos: { typeIndex: typeIndexEnum.integer_scalar_unsignedShort },
        authNZ: { typeIndex: typeIndexEnum.string_scalar },
    }
};

const type_userAndHost = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "",
    id: 0,
    fields: {
        user: { typeIndex: typeIndexEnum.string_scalar },
        host: { typeIndex: typeIndexEnum.string_scalar },
    }
};

const type_pvaMessage = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "message",
    fields: {
        requestID: { typeIndex: typeIndexEnum.integer_scalar_unsignedInt },
        // 0 === info, 1 === warning, 2 === error, 3 === fatal error
        messageType: { typeIndex: typeIndexEnum.integer_scalar_unsignedByte },
        // human readable string
        message: { typeIndex: typeIndexEnum.string_scalar },
    }
};

/**
 * Name of the user, "nobody" if the system does not know it, e.g. in a container. PVXS does the same.
 */
function getUserName(): string {
    try {
        return userInfo().username;
    } catch (e) {
        return "nobody";
    }
}

const isSuccess = (status: Record<string, any>) =>
    [PVA_STATUS_TYPE.OKOK, PVA_STATUS_TYPE.OK, PVA_STATUS_TYPE.WARNING].includes(status["type"]);

/**
 * TCP connection to a CA or PVA server, with all channels of this server.
 *
 * When it has a problem caused by others, all its channels are searched again, see destroySoft()
 *  (1) the TCP socket got an "error" or "close" event from the server
 *  (2) the server does not send anything for a while, see startWatchdog()
 *  (3) the server sends something that is not a message
 *
 * When it is closed actively by the client, its channels are gone, too, see destroyHard()
 *  (1) the whole program exits
 *  (2) there is no channel left in this TCPTransport
 *
 * It should only be created in Channel.createTcpTransport()
 */
export class TCPTransport {
    private readonly context: Context;

    // socket
    private readonly socket: Socket = new Socket();
    private readonly serverPort: number;
    private readonly serverAddress: string;
    private readonly serverSchedulingPriority: number;
    private readonly protocol: "pva" | "ca";
    private readonly key: string;
    private state: TCPTransport_STATES = TCPTransport_STATES.NOT_CONNECTED;
    // when the handshake was finished, undefined if it is not
    private greetedTime: number | undefined = undefined;
    // undefined until the CA server tells it, an old one does not
    private serverCaMinorVersion: number | undefined = undefined;

    /**
     * This endian is used for **encoding** TCP messages sent to the PVA server. It is set by
     * the PVA_PROTO_SET_BYTE_ORDER (0x02) message from the server.
     *
     * A received message is always decoded with the endian in its own header.
     */
    private endian: ENDIAN = ENDIAN.LITTLE;
    private readonly pvaTypesRegistry: Record<string, any> = {};
    // the authentication methods that the PVA server offers
    private pvaAuthenticationMethods: string[] = [];

    // key is the PV name
    private readonly channels: Map<string, Channel> = new Map();
    // key is the subscription ID, a message from the server carries only this ID
    private readonly monitors: Map<number, ChannelMonitor> = new Map();

    // message
    private readonly receiveBuffer: ReceiveBuffer;
    // segments of the PVA message that is being received
    private pvaSegments: Buffer[] = [];
    // size of their payloads
    private pvaSegmentsSize: number = 0;
    // The number of seconds without any data from the server. It is counted, because the clock of the computer may be set to
    // another time, and because the data that arrived during a pause of this process is not read yet when its timers run.
    private silentSeconds: number = 0;

    // asynchronous
    private readonly timeouts: Timeouts = new Timeouts();
    private readonly promises: Promises = new Promises();
    private readonly intervals: Intervals = new Intervals();

    private readonly networkStats: NetworkStats = new NetworkStats();

    constructor(
        context: Context,
        serverPort: number,
        serverAddress: string,
        serverSchedulingPriority: number,
        protocol: "pva" | "ca",
    ) {
        this.context = context;
        this.serverPort = serverPort;
        this.serverAddress = serverAddress;
        this.serverSchedulingPriority = serverSchedulingPriority;
        this.protocol = protocol;
        this.receiveBuffer = new ReceiveBuffer(protocol === "pva" ? splitPvaMessage : splitCaMessage);
        this.key = `${this.serverAddress}:${this.serverPort}:${this.serverSchedulingPriority}`;
        // after the key is generated
        context.getTcpTransports().addTcpTransport(this);
        this.startWatchdog();
    }

    // ----------------------- connection ---------------------------

    /**
     * Connect to IOC's TCP port. It returns at once if this is done already.
     *
     * If anything wrong with the connection process or the connection itself, soft destroy the TCPTransport.
     * This sends all channels that were associated with it before back to the search.
     *
     * @throws when the connection cannot be established
     */
    async connectSocket() {
        if (this.state === TCPTransport_STATES.DESTROYED) {
            throw new Error("Connect socket interrupted: this TCPTransport is DESTROYED");
        }
        if (this.state === TCPTransport_STATES.CONNECTING) {
            // for another channel
            await this.promises.get("TCP_SOCKET_CONNECT");
            return;
        }
        if (this.state !== TCPTransport_STATES.NOT_CONNECTED) {
            return;
        }
        this.setState(TCPTransport_STATES.CONNECTING);

        this.socket.on("data", (data: Buffer) => this.messageHandler(data));

        this.socket.on("error", (e: Error) => {
            GlobalMethods.errorLog(`Error on tcpTransport for ${this.serverAddress}:${this.serverPort}: ${e.message}`);
            this.destroySoft();
        });

        // emitted when remote TCP socket is closed gracefully, e.g. Ctrl+C the IOC,
        // or this TCP connection is rejected by the IOC
        this.socket.on("close", () => {
            GlobalMethods.infoLog(`TCP connection closed, destroy TCPTransport object for ${this.key}`);
            this.destroySoft();
        });

        try {
            // A PVA server sends this message as soon as the connection is made, the Promise must exist before that.
            this.promises.append("PVA_PROTO_CONNECTION_VALIDATION");
            const connected = this.promises.append("TCP_SOCKET_CONNECT");
            // A small message must not wait until the previous one is acknowledged, as in libca (tcpiiu.cpp) and PVXS (clientconn.cpp)
            this.socket.setNoDelay(true);
            this.socket.connect(this.serverPort, this.serverAddress, () => this.promises.resolve("TCP_SOCKET_CONNECT", ""));
            await connected;
            this.requireState(TCPTransport_STATES.CONNECTING);
            this.setState(TCPTransport_STATES.CONNECTED);
        } catch (e) {
            // destroy this TCPTransport object, and re-search all channels
            GlobalMethods.debugLog(`Error connecting to TCP port ${this.serverAddress}:${this.serverPort}.`, e);
            this.destroySoft();
            throw e;
        }
        GlobalMethods.infoLog(`TCPTransport ${this.key} initialization finished`);
    }

    /**
     * Handshake with the IOC, after the TCP connection is established. It returns at once if this is done already.
     *
     * For CA: send handshake messages to IOC: CA_PROTO_VERSION, CA_PROTO_CLIENT_NAME, and CA_PROTO_HOST_NAME
     * and wait for the reply of CA_PROTO_VERSION
     * the other 2 messages cause a reply of CA_PROTO_ACCESS_RIGHTS, which is handled in its own callback
     *
     * In old version CA server, the CA_PROTO_VERSION does not come with a reply. So we do not block
     * the high level function, i.e. instead of using "await handShakeWithIoc()", we use "handShakeWithIoc()"
     *
     * For PVA:
     * (1) the server sends PVA_PROTO_CONNECTION_VALIDATION as soon as the TCP connection is established. It contains some
     *     buffer sizes and the authentication methods of the server.
     * (2) the client replies with the same command: it selects a method, and sends its user and host name
     * (3) the server sends PVA_PROTO_CONNECTION_VALIDATED
     *
     * @throws when the TCPTransport is not connected, or is destroyed during the handshake
     */
    async handShakeWithIoc() {
        if (this.state === TCPTransport_STATES.GREETED) {
            return;
        }
        if (this.state === TCPTransport_STATES.HANDSHAKING) {
            // for another channel. A PVA channel must be created after the client is authenticated: some servers decide at this
            // moment if this user is allowed to write.
            await this.promises.get(this.protocol === "ca" ? "CA_PROTO_VERSION" : "PVA_PROTO_CONNECTION_VALIDATED");
            return;
        }
        this.requireState(TCPTransport_STATES.CONNECTED);
        this.setState(TCPTransport_STATES.HANDSHAKING);

        if (this.protocol === "ca") {
            const versionReply = this.promises.append("CA_PROTO_VERSION");
            this.sendFirstFewMessages();
            await versionReply;
        } else {
            const validated = this.promises.append("PVA_PROTO_CONNECTION_VALIDATED");
            await this.promises.get("PVA_PROTO_CONNECTION_VALIDATION");
            this.send_PVA_PROTO_CONNECTION_VALIDATION_RESPONSE();
            await validated;
        }

        this.requireState(TCPTransport_STATES.HANDSHAKING);
        this.setState(TCPTransport_STATES.GREETED);
        this.greetedTime = Date.now();

        if (this.protocol === "pva") {
            // The server closes the connection when it does not receive anything for its own EPICS_PVA_CONN_TMO.
            const period = this.context.getEnv("EPICS_PVA_CONN_TMO") * 3 / 8;
            this.intervals.start("PVA_ECHO", Math.max(MIN_PVA_ECHO_PERIOD, Math.min(MAX_PVA_ECHO_PERIOD, period)), () => this.send_PVA_PROTO_ECHO());
        }
    }

    /**
     * End connectSocket() or handShakeWithIoc() if this TCPTransport was destroyed while they waited.
     */
    private requireState(state: TCPTransport_STATES) {
        if (this.state !== state) {
            throw new Error(`TCPTransport ${this.key} is ${TCPTransport_STATES[this.state]} instead of ${TCPTransport_STATES[state]}`);
        }
    }

    /**
     * Disconnect from a server that does not send any data, also while we connect to it.
     *
     * A CA server is asked with a CA_PROTO_ECHO message after some time of silence, and it must reply. A PVA server always
     * sends something, because it replies to the periodic echo messages.
     */
    private startWatchdog() {
        const { echoTime, lifeTime } = this.getSilenceLimits();
        this.intervals.start("EVERY_SECOND", 1, () => {
            this.networkStats.update();
            this.silentSeconds++;
            if (this.silentSeconds >= lifeTime) {
                GlobalMethods.infoLog(`Server ${this.key} was silent for ${this.silentSeconds} s, disconnect`);
                this.destroySoft();
            } else if (this.silentSeconds === echoTime && this.state >= TCPTransport_STATES.HANDSHAKING) {
                this.send_CA_PROTO_ECHO();
            }
        }, false);
    }

    /**
     * Seconds without any data from the server until we send a CA_PROTO_ECHO, and until the connection is taken for lost
     */
    private getSilenceLimits(): { echoTime: number | undefined, lifeTime: number } {
        if (this.protocol === "pva") {
            // the first second is not a full one, it ends with the next check
            return { echoTime: undefined, lifeTime: this.context.getEnv("EPICS_PVA_CONN_TMO") + 1 };
        }
        if (this.context.getEnvInstance().getEnvSource("EPICS_CA_CONN_TMO") !== "default") {
            // as in libca (tcpRecvWatchdog.cpp)
            const echoTime = Math.ceil(this.context.getEnv("EPICS_CA_CONN_TMO"));
            return { echoTime: echoTime, lifeTime: echoTime + ECHO_TIMEOUT };
        }
        const beaconPeriod = this.context.getEnv("EPICS_CA_BEACON_PERIOD");
        const echoTime = Math.ceil(beaconPeriod + 1);
        return { echoTime: echoTime, lifeTime: Math.max(beaconPeriod * 2 + 1, echoTime + ECHO_TIMEOUT) };
    }

    /**
     * Check a CA server whose beacons became irregular, e.g. because the IOC was rebooted.
     *
     * The beacons alone are not a proof: they may be lost on the network, or we may have been too busy to read them in
     * time. A server that is alive replies to CA_PROTO_ECHO. If it does not reply, the connection is lost.
     */
    checkServerIsAlive() {
        if (this.timeouts.isRunning("ECHO") || this.state !== TCPTransport_STATES.GREETED) {
            return;
        }
        let hasReplied = false;
        this.socket.once("data", () => { hasReplied = true; });
        this.send_CA_PROTO_ECHO();
        this.timeouts.start("ECHO", ECHO_TIMEOUT, () => {
            // If this process was paused, the timers run before the socket is read. Let it read the reply first.
            setImmediate(() => {
                if (!hasReplied) {
                    this.destroySoft();
                }
            });
        });
    }

    // ----------------------- senders ------------------------------

    /**
     * Send one or several complete messages.
     *
     * All messages of one turn of the event loop leave together, e.g. the requests for all PVs of a display.
     */
    send(data: Buffer, numberOfMessages: number = 1) {
        if (this.state === TCPTransport_STATES.DESTROYED) {
            // the channels say goodbye while they are being destroyed, but the connection is already lost
            return;
        }
        this.logMessage(data, "Sending TCP");
        this.networkStats.countSent(data.length, numberOfMessages);
        if (this.socket.writableCorked === 0) {
            this.socket.cork();
            process.nextTick(() => this.socket.uncork());
        }
        this.socket.write(data);
    }

    /** Whether the server has not read the previous messages for so long that they would fill the memory. */
    isCongested(): boolean {
        return this.socket.writableLength > MAX_UNSENT_BYTES;
    }

    sendPvaMessage(command: PVA_COMMANDS, ...payload: Buffer[]) {
        this.send(generatePvaMessage(command, this.endian, ...payload));
    }

    /**
     * Send out 3 messages to IOC right after the TCP connection is established.
     *
     * (1) CA_PROTO_VERSION, it must be the first one
     *
     * (2) CA_PROTO_CLIENT_NAME
     *
     * (3) CA_PROTO_HOST_NAME
     */
    private sendFirstFewMessages() {
        const userName = encodePaddedString(getUserName());
        const hostName = encodePaddedString(hostname());
        this.send(Buffer.concat([
            generateCAHeader(CA_COMMANDS.CA_PROTO_VERSION, 0, this.serverSchedulingPriority, CA_MINOR_PROTOCOL_REVISION, 0, 0),
            generateCAHeader(CA_COMMANDS.CA_PROTO_CLIENT_NAME, userName.length, 0, 0, 0, 0),
            userName,
            generateCAHeader(CA_COMMANDS.CA_PROTO_HOST_NAME, hostName.length, 0, 0, 0, 0),
            hostName,
        ]), 3);
    }

    private send_CA_PROTO_ECHO() {
        this.send(generateCAHeader(CA_COMMANDS.CA_PROTO_ECHO, 0, 0, 0, 0, 0));
    }

    send_CA_PROTO_CLEAR_CHANNEL(channelServerID: number, channelClientID: number) {
        this.send(generateCAHeader(CA_COMMANDS.CA_PROTO_CLEAR_CHANNEL, 0, 0, 0, channelServerID, channelClientID));
    }

    send_PVA_PROTO_DESTROY_CHANNEL(channelServerID: number, channelClientID: number) {
        const payload = Buffer.alloc(8);
        // the ID of the server is the first one, unlike in PVA_PROTO_CREATE_CHANNEL
        writeUInt32(channelServerID, payload, 0, this.endian);
        writeUInt32(channelClientID, payload, 4, this.endian);
        this.sendPvaMessage(PVA_COMMANDS.PVA_PROTO_DESTROY_CHANNEL, payload);
    }

    private send_PVA_PROTO_ECHO() {
        // the server sends the payload back, it is an empty array of bytes
        this.sendPvaMessage(PVA_COMMANDS.PVA_PROTO_ECHO, Buffer.from([0]));
    }

    /**
     * Tell the server who we are. The method "ca" is only used if the server offers it, as in PVXS (clientconn.cpp).
     */
    private send_PVA_PROTO_CONNECTION_VALIDATION_RESPONSE() {
        const method = this.pvaAuthenticationMethods.includes("ca") ? "ca" : "anonymous";
        const response = encodeData(type_connectionValidationResponse, {
            clientReceiveBufferSize: 16000,
            clientIntrospectionRegistryMaxSize: 16000,
            connectionQos: 0,
            authNZ: method,
        }, this.endian);
        const credentials = method === "ca" ? [
            encodeType(type_userAndHost, this.endian),
            encodeData(type_userAndHost, { user: getUserName(), host: hostname() }, this.endian),
        ] : [Buffer.from([NULL_SIZE])]; // no type and no data
        this.sendPvaMessage(PVA_COMMANDS.PVA_PROTO_CONNECTION_VALIDATION, response, ...credentials);
    }

    // ----------------------- destroy ------------------------------

    /**
     * Destroy this TCPTransport and all its channels. They are not connected again.
     */
    destroyHard() {
        this.destroy("hard");
    }

    /**
     * Destroy this TCPTransport. Its channels are searched again, and connected with a new TCPTransport.
     */
    destroySoft() {
        this.destroy("soft");
    }

    /**
     * Destroy a TCPTransport
     *
     * (1) set new state to DESTROYED
     *
     * (2) destroy all channels, soft or hard
     *
     * (3) send the messages that wait for the end of this turn, and destroy TCP socket, it only emits a "close" event.
     *     For hard destroy wait until the server has taken all data.
     *
     * (4) reject all promises and clear all timers
     *
     * (5) remove TCPTransport from TCPTransports, and drop the data of incomplete messages
     */
    private destroy(option: "soft" | "hard") {
        // (1)
        if (this.state === TCPTransport_STATES.DESTROYED) {
            return;
        }
        this.setState(TCPTransport_STATES.DESTROYED);

        // (2)
        // the channels remove themselves from the list
        const channels = [...this.channels.values()];
        if (option === "soft") {
            const workingTime = this.greetedTime === undefined ? 0 : (Date.now() - this.greetedTime) / 1000;
            const delay = this.context.getTcpTransports().obtainReconnectDelay(`${this.serverAddress}:${this.serverPort}`, workingTime);
            channels.forEach(channel => channel.destroySoft(delay));
        } else {
            channels.forEach(channel => channel.destroyHard());
        }

        // (3)
        this.socket.uncork();
        if (option === "hard" && !this.socket.connecting && this.socket.writableLength > 0) {
            // e.g. a large array that was written just before its channel is closed
            this.socket.setTimeout(CLOSING_TIMEOUT * 1000, () => this.socket.destroy());
            this.socket.destroySoon();
        } else {
            this.socket.destroy();
        }

        // (4)
        this.promises.rejectAll(`TCPTransoprt destoryed ${option}ly`);
        this.timeouts.clearAll();
        this.intervals.clearAll();

        // (5)
        this.context.getTcpTransports().removeTcpTransport(this);
        this.receiveBuffer.clear();
        this.pvaSegments = [];
    }

    // ------------------------ message handlers --------------------

    /**
     * Handle the data from the server.
     *
     * The handlers of the messages should only process as little data as possible. Most of the time they end the waiting of
     * another function, e.g. in the Channel, by using Promises.resolve().
     */
    messageHandler(data: Buffer) {
        if (this.state === TCPTransport_STATES.DESTROYED) {
            // the socket is still sending its last data
            return;
        }
        this.silentSeconds = 0;
        const { messages, isCorrupt } = this.receiveBuffer.add(data);
        this.networkStats.countReceived(data.length, messages.length);

        for (const message of messages) {
            // a handler may have closed the connection
            if (this.getState() === TCPTransport_STATES.DESTROYED) {
                return;
            }
            this.logMessage(message, "Received TCP");
            try {
                if (this.protocol === "pva") {
                    this.handlePvaMessage(message);
                } else {
                    this.handleCaMessage(message);
                }
            } catch (e) {
                // the other messages are still good
                GlobalMethods.errorLog(e);
            }
        }

        if (isCorrupt) {
            // we cannot find the next message in this stream any more
            GlobalMethods.errorLog(`Server ${this.key} sent an invalid message header, reconnect.`);
            this.destroySoft();
        }
    }

    private logMessage(message: Buffer, direction: string) {
        printMsg(message, { address: this.serverAddress, port: this.serverPort }, direction);
    }

    // ---------------------- PVA message handlers ------------------

    private handlePvaMessage(receivedMessage: Buffer) {
        if (readPvaMessageType(receivedMessage, 0) === PVA_MESSAGE_TYPE.CONTROL) {
            // control messages may arrive between the segments of another message
            if (readPvaCommand(receivedMessage, 0) === PVA_COMMANDS.PVA_PROTO_SET_BYTE_ORDER) {
                this.endian = readPvaEndian(receivedMessage, 0);
            }
            return;
        }
        const message = this.joinPvaSegments(receivedMessage);
        if (message === undefined) {
            return;
        }

        setPvaTypesRegistry(this);
        try {
            this.handleCompletePvaMessage(message);
        } finally {
            if (isPvaTypeMissing()) {
                // only a new connection has all types again
                GlobalMethods.errorLog(`PVA server ${this.key} refers to a type that is not known, reconnect.`);
                this.destroySoft();
            }
        }
    }

    private handleCompletePvaMessage(message: Buffer) {
        const command: PVA_COMMANDS = readPvaCommand(message, 0);
        switch (command) {
            case PVA_COMMANDS.PVA_PROTO_CONNECTION_VALIDATION:
                this.handle_PVA_PROTO_CONNECTION_VALIDATION(message);
                break;
            case PVA_COMMANDS.PVA_PROTO_CONNECTION_VALIDATED:
                this.handle_PVA_PROTO_CONNECTION_VALIDATED(message);
                break;
            case PVA_COMMANDS.PVA_PROTO_CREATE_CHANNEL:
                this.handle_PVA_PROTO_CREATE_CHANNEL(message);
                break;
            case PVA_COMMANDS.PVA_PROTO_DESTROY_CHANNEL:
                this.handle_PVA_PROTO_DESTROY_CHANNEL(message);
                break;
            case PVA_COMMANDS.PVA_PROTO_CHANNEL_GET:
            case PVA_COMMANDS.PVA_PROTO_CHANNEL_PUT:
            case PVA_COMMANDS.PVA_PROTO_GET_INTROSPECTION_TYPE:
                this.handlePvaReply(message, command);
                break;
            case PVA_COMMANDS.PVA_PROTO_CHANNEL_MONITOR:
                this.handle_PVA_PROTO_CHANNEL_MONITOR(message);
                break;
            case PVA_COMMANDS.PVA_PROTO_MESSAGE:
                GlobalMethods.infoLog("Received message from IOC:", decodeData(type_pvaMessage, message, PVA_MSG_HEADER_SIZE, readPvaEndian(message, 0)));
                break;
        }
    }

    /**
     * Put the segments of a PVA message together. The servers of EPICS base split arrays of 64 kB and more.
     *
     * @returns the complete message, or undefined if there are more segments to come
     */
    private joinPvaSegments(message: Buffer): Buffer | undefined {
        const segmentType = readPvaSegmentation(message, 0);
        const firstSegment = this.pvaSegments[0];
        const isContinuation = segmentType === PVA_MESSAGE_SEGMENT_TYPE.MIDDLE || segmentType === PVA_MESSAGE_SEGMENT_TYPE.LAST;

        if (isContinuation !== (firstSegment !== undefined) ||
            (isContinuation && readPvaCommand(message, 0) !== readPvaCommand(firstSegment, 0))) {
            GlobalMethods.errorLog(`PVA server ${this.key} sent the segments of a message in a wrong order, reconnect.`);
            this.destroySoft();
            return undefined;
        }
        if (segmentType === PVA_MESSAGE_SEGMENT_TYPE.NOT_SEGMENT) {
            return message;
        }

        this.pvaSegmentsSize = (isContinuation ? this.pvaSegmentsSize : 0) + message.length - PVA_MSG_HEADER_SIZE;
        if (this.pvaSegmentsSize > MAX_PAYLOAD_SIZE) {
            GlobalMethods.errorLog(`PVA server ${this.key} sent a message that is too large, reconnect.`);
            this.destroySoft();
            return undefined;
        }
        this.pvaSegments.push(message);
        if (segmentType !== PVA_MESSAGE_SEGMENT_TYPE.LAST) {
            return undefined;
        }

        // the header of the first segment, without the segment bits, for the payloads of all segments
        const header = Buffer.from(firstSegment.subarray(0, PVA_MSG_HEADER_SIZE));
        header[PVA_MSG_HEADER_OFFSETS.flags] = header[PVA_MSG_HEADER_OFFSETS.flags] & ~0x30;
        const payloads = this.pvaSegments.map((segment) => segment.subarray(PVA_MSG_HEADER_SIZE));
        setPayloadSizeInPvaHeader(header, this.pvaSegmentsSize, readPvaEndian(header, 0));
        this.pvaSegments = [];
        return Buffer.concat([header, ...payloads], PVA_MSG_HEADER_SIZE + this.pvaSegmentsSize);
    }

    private handle_PVA_PROTO_CONNECTION_VALIDATION(message: Buffer) {
        try {
            const data = decodeData(type_connectionValidation, message, PVA_MSG_HEADER_SIZE, readPvaEndian(message, 0));
            this.pvaAuthenticationMethods = data["authNZ"];
            this.promises.resolve("PVA_PROTO_CONNECTION_VALIDATION", "");
        } catch (e) {
            this.promises.reject("PVA_PROTO_CONNECTION_VALIDATION", e);
            throw e;
        }
    }

    private handle_PVA_PROTO_CONNECTION_VALIDATED(message: Buffer) {
        try {
            const status = decodeStatus(message, PVA_MSG_HEADER_SIZE, readPvaEndian(message, 0));
            if (!isSuccess(status)) {
                // PVXS goes on, too: the server may still allow everything that does not need a known user
                GlobalMethods.errorLog(`PVA server ${this.key} does not accept our user name, continue without it.`, status);
            }
            this.promises.resolve("PVA_PROTO_CONNECTION_VALIDATED", "");
        } catch (e) {
            this.promises.reject("PVA_PROTO_CONNECTION_VALIDATED", e);
            throw e;
        }
    }

    private handle_PVA_PROTO_CREATE_CHANNEL(message: Buffer) {
        const endian = readPvaEndian(message, 0);
        const channelClientID = readUInt32(message, PVA_MSG_HEADER_SIZE, endian);
        const channelServerID = readUInt32(message, PVA_MSG_HEADER_SIZE + 4, endian);
        const channel = this.getChannelBeingCreated(channelClientID);
        try {
            const status = decodeStatus(message, PVA_MSG_HEADER_SIZE + 8, endian);
            if (channel === undefined) {
                if (isSuccess(status) && this.isAbandonedChannel(channelClientID, channelServerID)) {
                    this.send_PVA_PROTO_DESTROY_CHANNEL(channelServerID, channelClientID);
                }
            } else if (isSuccess(status)) {
                channel.setChannelServerID(channelServerID);
                channel.getPromises().resolve("CREATE_CHANNEL", "");
            } else {
                GlobalMethods.infoLog(`PVA server ${this.key} refused to create channel ${channel.getName()}:`, status);
                this.handleChannelDeletedByServer(channel);
            }
        } catch (e) {
            channel?.getPromises().reject("CREATE_CHANNEL", e);
            throw e;
        }
    }

    /**
     * The server closes a channel, e.g. a gateway that has lost the PV. The TCP connection stays open.
     *
     * It is also the reply to our own PVA_PROTO_DESTROY_CHANNEL. In this case the channel is destroyed already, or it is
     * created again and has another server ID.
     */
    private handle_PVA_PROTO_DESTROY_CHANNEL(message: Buffer) {
        const endian = readPvaEndian(message, 0);
        // the ID of the server is the first one, unlike in PVA_PROTO_CREATE_CHANNEL
        const channelServerID = readUInt32(message, PVA_MSG_HEADER_SIZE, endian);
        const channelClientID = readUInt32(message, PVA_MSG_HEADER_SIZE + 4, endian);
        const channel = this.context.getChannelByClientID(channelClientID, "pva");
        if (channel?.getTcpTransport() === this && channel.getChannelServerID() === channelServerID) {
            this.handleChannelDeletedByServer(channel);
        }
    }

    /**
     * Reply to a GET, PUT or GET_FIELD request.
     *
     * GET and PUT consist of two requests with the same ID: INIT, whose reply is the type of the data, and then the operation
     * itself. GET_FIELD has no subcommand, its reply is a type, too.
     */
    private handlePvaReply(message: Buffer, command: PVA_COMMANDS) {
        const endian = readPvaEndian(message, 0);
        const ios = this.context.getReadWriteIos();
        const ioID = readUInt32(message, PVA_MSG_HEADER_SIZE, endian);
        const hasSubcommand = command !== PVA_COMMANDS.PVA_PROTO_GET_INTROSPECTION_TYPE;
        const isTypeReply = !hasSubcommand || (message[PVA_MSG_HEADER_SIZE + 4] & PVA_SUBCOMMAND_INIT) !== 0;
        try {
            const status = decodeStatus(message, PVA_MSG_HEADER_SIZE + (hasSubcommand ? 5 : 4), endian);
            const offset = getDecodingDataNewOffset();
            if (!isSuccess(status)) {
                ios.rejectIo(ioID, status);
            } else if (isTypeReply) {
                ios.resolveIo(ioID, decodeType(message, offset, endian));
            } else if (command === PVA_COMMANDS.PVA_PROTO_CHANNEL_PUT) {
                ios.resolveIo(ioID, status);
            } else {
                // The data has the type of the INIT reply, but only with the fields in this list.
                const changedBitSets = decodeBitSets(message, offset, endian);
                ios.resolveIo(ioID, { changedBitSets, message, offset: getDecodingDataNewOffset(), endian });
            }
        } catch (e) {
            ios.rejectIo(ioID, e);
            throw e;
        }
    }

    private handle_PVA_PROTO_CHANNEL_MONITOR(message: Buffer) {
        const endian = readPvaEndian(message, 0);
        const monitor = this.getMonitor(readUInt32(message, PVA_MSG_HEADER_SIZE, endian));
        const subcommand = message[PVA_MSG_HEADER_SIZE + 4];
        const offset = PVA_MSG_HEADER_SIZE + 5;

        if (subcommand & PVA_SUBCOMMAND_INIT) {
            this.handlePvaMonitorType(monitor, message, offset, endian);
        } else if (monitor !== undefined && (subcommand & PVA_SUBCOMMAND_LAST)) {
            this.handlePvaMonitorEnd(monitor, message, offset, endian);
        } else if (monitor !== undefined) {
            this.updatePvaMonitor(monitor, message, offset, endian);
        }
    }

    /**
     * Decode the type also when the monitor was closed meanwhile: the server may define a type only once, and refer to it
     * in later messages by its ID.
     */
    private handlePvaMonitorType(monitor: ChannelMonitor | undefined, message: Buffer, offset: number, endian: ENDIAN) {
        try {
            const status = decodeStatus(message, offset, endian);
            if (isSuccess(status)) {
                const type = decodeType(message, getDecodingDataNewOffset(), endian);
                monitor?.getPromises().resolve("PVA_PROTO_CHANNEL_MONITOR_INIT", type);
            } else {
                monitor?.getPromises().reject("PVA_PROTO_CHANNEL_MONITOR_INIT", status);
            }
        } catch (e) {
            monitor?.getPromises().reject("PVA_PROTO_CHANNEL_MONITOR_INIT", e);
            throw e;
        }
    }

    /**
     * The server ends this subscription, or reports an error for it. The status comes before the optional last data.
     */
    private handlePvaMonitorEnd(monitor: ChannelMonitor, message: Buffer, offset: number, endian: ENDIAN) {
        try {
            const status = decodeStatus(message, offset, endian);
            GlobalMethods.errorLog(`PVA server ${this.key} ended the subscription of ${monitor.getChannel().getName()}`, status);
            const dataOffset = getDecodingDataNewOffset();
            if (dataOffset < message.length) {
                this.updatePvaMonitor(monitor, message, dataOffset, endian);
            }
        } finally {
            // there will be no more updates, the last value must not look like a live one
            monitor.restart();
        }
    }

    /**
     * The message contains the numbers of the changed fields and their values, and after that the numbers of the fields that have
     * changed several times since the last message, because the client was too slow.
     */
    private updatePvaMonitor(monitor: ChannelMonitor, message: Buffer, offset: number, endian: ENDIAN) {
        try {
            const changedBitSets = decodeBitSets(message, offset, endian);
            const dataOffset = getDecodingDataNewOffset();
            // use the monitor's type, not the channel's type
            const reducedType = reduceStructTypeWithBitSets(monitor.getPvaType(), changedBitSets);
            const data = decodeData(reducedType, message, dataOffset, endian);
            const overrunBitSets = decodeBitSets(message, getDecodingDataNewOffset(), endian);
            monitor.setPvaData(data, overrunBitSets.length === 0 ? undefined : reduceStructTypeWithBitSets(monitor.getPvaType(), overrunBitSets));
        } catch (e) {
            if (monitor.getPromises().get("PVA_PROTO_CHANNEL_MONITOR") !== undefined) {
                monitor.getPromises().reject("PVA_PROTO_CHANNEL_MONITOR", e);
            } else {
                // The server sends only what changes. Without this update the present value would stay wrong.
                monitor.restart();
            }
            throw e;
        }
        monitor.getPromises().resolve("PVA_PROTO_CHANNEL_MONITOR", "");
        monitor.getListener()?.(monitor);
    }

    // ---------------- created and deleted channels ----------------

    /**
     * The server deleted or refused a channel. Search it again after a while: the PV may come back, on this or another server.
     */
    private handleChannelDeletedByServer(channel: Channel) {
        // the server does not know this ID any more, do not ask it to delete the channel again
        channel.setChannelServerID(NO_CHANNEL_SERVER_ID);
        channel.destroySoft(REFUSED_CHANNEL_DELAY);
    }

    /**
     * Get the channel that waits for the reply of its CA_PROTO_CREATE_CHAN or PVA_PROTO_CREATE_CHANNEL message from this server.
     *
     * It is undefined if the channel was closed in the meantime.
     */
    private getChannelBeingCreated(channelClientID: number): Channel | undefined {
        const channel = this.context.getChannelByClientID(channelClientID, this.protocol);
        return channel?.getTcpTransport() === this && channel.getState() === Channel_STATES.RESOLVED ? channel : undefined;
    }

    /**
     * If the server has created a channel that nobody waits for any more. It must be deleted on the server, otherwise it stays
     * there as long as the TCP connection. A reply that is received twice must not delete the channel in use.
     */
    private isAbandonedChannel(channelClientID: number, channelServerID: number): boolean {
        const channel = this.context.getChannelByClientID(channelClientID, this.protocol);
        return channel?.getTcpTransport() !== this || channel.getChannelServerID() !== channelServerID;
    }

    // ---------------------- CA message handlers -------------------

    private handleCaMessage(message: Buffer) {
        const { command, dataCount } = readCaHeader(message);
        switch (command) {
            case CA_COMMANDS.CA_PROTO_VERSION:
                this.serverCaMinorVersion = dataCount;
                this.promises.resolve("CA_PROTO_VERSION", "");
                break;
            case CA_COMMANDS.CA_PROTO_ACCESS_RIGHTS:
                this.handle_CA_PROTO_ACCESS_RIGHTS(message);
                break;
            case CA_COMMANDS.CA_PROTO_CREATE_CHAN:
                this.handle_CA_PROTO_CREATE_CHAN(message);
                break;
            case CA_COMMANDS.CA_PROTO_WRITE_NOTIFY:
                this.handle_CA_PROTO_WRITE_NOTIFY(message);
                break;
            case CA_COMMANDS.CA_PROTO_READ_NOTIFY:
                this.handle_CA_PROTO_READ_NOTIFY(message);
                break;
            case CA_COMMANDS.CA_PROTO_EVENT_ADD:
                this.handle_CA_PROTO_EVENT_ADD(message);
                break;
            case CA_COMMANDS.CA_PROTO_ERROR:
                this.handle_CA_PROTO_ERROR(message);
                break;
            case CA_COMMANDS.CA_PROTO_SERVER_DISCONN:
            case CA_COMMANDS.CA_PROTO_CREATE_CH_FAIL:
                this.handleCaChannelDeleted(message);
                break;
        }
    }

    private handle_CA_PROTO_ACCESS_RIGHTS(message: Buffer) {
        const { parameter1: channelClientID, parameter2: accessRight } = readCaHeader(message);
        const channel = this.context.getChannelByClientID(channelClientID, "ca");
        if (channel?.getTcpTransport() !== this) {
            // the channel was closed in the meantime
            return;
        }
        if (accessRight in Channel_ACCESS_RIGHTS) {
            GlobalMethods.infoLog(`Channel "${channel.getName()}" has access right "${Channel_ACCESS_RIGHTS[accessRight]}"`);
            channel.setAccessRight(accessRight);
        } else {
            GlobalMethods.infoLog(`CA_PROTO_ACCESS_RIGHTS for channel ${channel.getName()} returns an illegal access right value ${accessRight}`);
        }
    }

    private handle_CA_PROTO_CREATE_CHAN(message: Buffer) {
        // an old server (CA <= 4.11) does not reply to CA_PROTO_VERSION, this is the end of the handshake with it
        this.promises.resolve("CA_PROTO_VERSION", "");

        const { dataType: dbrType, dataCount, parameter1: channelClientID, parameter2: channelServerID } = readCaHeader(message);
        const channel = this.getChannelBeingCreated(channelClientID);
        if (channel !== undefined) {
            channel.setChannelServerID(channelServerID);
            // the intrinsic value count and DBR type
            channel.setValueCount(dataCount);
            channel.setDbrType(dbrType);
            channel.getPromises().resolve("CREATE_CHANNEL", "");
        } else if (this.isAbandonedChannel(channelClientID, channelServerID)) {
            this.send_CA_PROTO_CLEAR_CHANNEL(channelServerID, channelClientID);
        }
    }

    /**
     * The server deleted the channel, e.g. a gateway that has lost the PV, or it replied to the search but cannot create the
     * channel. The TCP connection stays open.
     */
    private handleCaChannelDeleted(message: Buffer) {
        const channel = this.context.getChannelByClientID(readCaHeader(message).parameter1, "ca");
        if (channel?.getTcpTransport() === this) {
            this.handleChannelDeletedByServer(channel);
        }
    }

    private handle_CA_PROTO_WRITE_NOTIFY(message: Buffer) {
        const { parameter1: ecaCode, parameter2: ioID } = readCaHeader(message);
        this.context.getReadWriteIos().resolveIo(ioID, ecaCode);
    }

    /**
     * The first parameter of the reply is the status. If the read is not allowed or fails, the server sends zeros
     * as data, which must not be taken for the value of the PV.
     */
    private handle_CA_PROTO_READ_NOTIFY(message: Buffer) {
        const { parameter1: ecaCode, parameter2: ioID } = readCaHeader(message);
        if (ecaCode === ECA_VALUES.ECA_NORMAL) {
            this.context.getReadWriteIos().resolveIo(ioID, message);
        } else {
            this.context.getReadWriteIos().rejectIo(ioID, ECA.decode(ecaCode));
        }
    }

    private handle_CA_PROTO_EVENT_ADD(message: Buffer) {
        const { payloadSize, parameter1: ecaCode, parameter2: subscriptionId } = readCaHeader(message);
        const monitor = this.getMonitor(subscriptionId);
        // without a payload it is the reply to CA_PROTO_EVENT_CANCEL
        if (monitor === undefined || payloadSize === 0) {
            return;
        }
        const channel = monitor.getChannel();
        monitor.setState(ChannelMonitor_STATES.SUBSCRIBED);

        if (ecaCode !== ECA_VALUES.ECA_NORMAL && monitor.isForProperties()) {
            // the value has another monitor, which tells whether it can be read
            GlobalMethods.debugLog(`Property monitor of ${channel.getName()} on server ${this.key} got an error`, ECA.decode(ecaCode));
            monitor.getPromises().resolve("CA_PROTO_EVENT_ADD", "");
            return;
        }
        if (ecaCode !== ECA_VALUES.ECA_NORMAL) {
            // The data is not valid, e.g. the read access was withdrawn. The subscription is still active: the server sends
            // the value when it can be read again. Until then the last value must not look like a live one.
            GlobalMethods.errorLog(`Monitor of ${channel.getName()} on server ${this.key} got an error`, ECA.decode(ecaCode));
            monitor.getPromises().resolve("CA_PROTO_EVENT_ADD", "");
            channel.destroySoftCallback();
            return;
        }

        try {
            channel.getDbr().decodeMessage(message);
        } finally {
            // the subscription is active, also when this value cannot be decoded
            monitor.getPromises().resolve("CA_PROTO_EVENT_ADD", "");
        }
        monitor.getListener()?.(monitor);
    }

    /**
     * The server could not carry out a request. The payload is the header of this request, followed by a text.
     *
     * The function that waits for the reply must end, there will be no other reply.
     */
    private handle_CA_PROTO_ERROR(message: Buffer) {
        const { parameter1: channelClientID, parameter2: ecaCode, headerSize } = readCaHeader(message);
        const eca = ECA.decode(ecaCode);
        const request = readCaHeader(message, headerSize);
        const text = message.subarray(headerSize + request.headerSize).toString().split("\0")[0];
        const channelName = this.context.getChannelByClientID(channelClientID, "ca")?.getName() ?? "unknown";
        const monitor = request.command === CA_COMMANDS.CA_PROTO_EVENT_ADD ? this.getMonitor(request.parameter2) : undefined;
        const problem = `CA server ${this.key} reports an error for channel ${channelName}, request 0x${request.command.toString(16)}: ${eca.name} ${text}`;
        if (monitor?.isForProperties()) {
            GlobalMethods.debugLog(problem);
        } else {
            GlobalMethods.errorLog(problem);
        }

        if (request.command === CA_COMMANDS.CA_PROTO_READ_NOTIFY || request.command === CA_COMMANDS.CA_PROTO_WRITE_NOTIFY) {
            this.context.getReadWriteIos().rejectIo(request.parameter2, eca);
        } else if (monitor !== undefined) {
            // the server does not have this subscription
            monitor.setState(ChannelMonitor_STATES.FAILED);
            monitor.getPromises().reject("CA_PROTO_EVENT_ADD", eca.name);
        }
    }

    // -------------------- channel monitors ------------------------

    /**
     * Get the ChannelMonitor by its subscription ID
     */
    getMonitor(subscriptionId: number): ChannelMonitor | undefined {
        return this.monitors.get(subscriptionId);
    }

    addMonitor(newMonitor: ChannelMonitor) {
        this.monitors.set(newMonitor.getSubscriptionId(), newMonitor);
    }

    removeMonitor(subscriptionId: number) {
        this.monitors.delete(subscriptionId);
    }

    // ------------------------- channels ---------------------------

    /**
     * Associate a Channel object with this TCPTransport object, on both sides.
     */
    associateChannel(channel: Channel) {
        channel.setTcpTransport(this);
        this.channels.set(channel.getName(), channel);
    }

    /**
     * Remove a channel. The connection is closed together with its last channel.
     */
    removeChannel(channelName: string) {
        this.channels.delete(channelName);
        if (this.channels.size === 0) {
            this.destroyHard();
        }
    }

    getChannels(): Channel[] {
        return [...this.channels.values()];
    }

    // ---------------------- getters and setters -------------------

    getState(): TCPTransport_STATES {
        return this.state;
    }

    private setState(newState: TCPTransport_STATES) {
        this.state = newState;
    }

    getServerAddress(): string {
        return this.serverAddress;
    }

    getServerPort(): number {
        return this.serverPort;
    }

    getServerCaMinorVersion(): number | undefined {
        return this.serverCaMinorVersion;
    }

    getKey(): string {
        return this.key;
    }

    getNetworkStats() {
        return this.networkStats.getLastSecond();
    }

    /**
     * Get the endian of the PVA messages to this server
     */
    getEndian(): ENDIAN {
        return this.endian;
    }

    /**
     * The types that this server has defined with an ID. It may refer to them in all later messages.
     */
    getPvaTypesRegistry() {
        return this.pvaTypesRegistry;
    }
}
