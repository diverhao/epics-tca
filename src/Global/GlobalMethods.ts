import { Buffer } from "buffer";
import {
    CA_COMMANDS, CA_EXT_MSG_HEADER_OFFSETS, CA_EXT_MSG_HEADER_SIZE, CA_MSG_HEADER_OFFSETS, CA_MSG_HEADER_SIZE, CA_MSG_HEADER_SIZES,
    MAX_PAYLOAD_SIZE, PVA_COMMANDS, PVA_ENDIAN, PVA_MESSAGE_SEGMENT_TYPE, PVA_MESSAGE_TYPE, PVA_MSG_HEADER_OFFSETS, PVA_MSG_HEADER_SIZE, PVA_PROTOCOL_VERSION,
} from "./Constants";
import { ENDIAN, readUInt32, readUInt8, writeUInt32 } from "../PvaData/PvaMethods";


// ------------- log ---------------------

export enum type_log_levels {
    "trace",
    "debug",
    "info",
    "warn",
    "error",
    "fatal",
};

export class GlobalMethods {

    static logLevel: type_log_levels = type_log_levels.info;


    static debugLog(...args: any[]) {
        if (this.logLevel <= type_log_levels.debug) {
            console.log(`\x1b[36m`, `[DEBUG]:`, `\x1b[0m`, ...args);
        }
    }

    static infoLog(...args: any[]) {
        if (this.logLevel <= type_log_levels.info) {
            console.log(`\x1b[34m`, `[INFO]: `, `\x1b[0m`, ...args);
        }
    }

    static errorLog(...args: any[]) {
        if (this.logLevel <= type_log_levels.error) {
            console.log(`\x1b[31m`, `[ERROR]:`, `\x1b[0m`, ...args);
        }
    }
}

// -------------------- ip address ---------------

export function ipString2Int(ip: string): number | undefined {
    if (!isIPaddr(ip)) {
        return undefined;
    }
    return ip.split(".").reduce((ipInt, octet) => (ipInt << 8) + parseInt(octet, 10), 0) >>> 0;
}

export function ipInt2String(ip: number): string {
    let d = `${ip % 256}`;
    for (var i = 3; i > 0; i--) {
        ip = Math.floor(ip / 256);
        d = `${ip % 256}.${d}`;
    }
    return d;
}

export const isIPaddr = (ip: string) => /^(([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])(\.(?!$)|$)){4}$/.test(ip);

// -------------- buffer ----------------------

/**
 * Encode a string for a Channel Access message. The size is a multiple of 8, with at least one 0 at the end: a server closes 
 * the connection when a user or host name does not end with 0.
 */
export function encodePaddedString(str: string): Buffer {
    const buffer = Buffer.alloc((Math.floor(Buffer.byteLength(str) / 8) + 1) * 8);
    buffer.write(str);
    return buffer;
}

// first byte of each PVA message
export const PVA_MAGIC = 0xca;
const EMPTY_BUFFER = Buffer.alloc(0);
const LAST_CA_COMMAND = Math.max(...Object.values(CA_COMMANDS));

/**
 * Result of splitting a buffer to messages
 */
export type type_split_messages = {
    // complete messages
    messages: Buffer[],
    // the rest, i.e. the beginning of an incomplete message
    residualMessage: Buffer,
    // smallest size of the residualMessage that can be a complete message
    requiredSize: number,
    // the data after the complete messages does not start with a valid header, it is dropped
    isCorrupt: boolean,
}

/**
 * Split a message buffer to one or multiple Channel Access messages
 * 
 * The message buffer may come in with multiple CA messages together.
 */
export function splitCaMessage(msg: Buffer): type_split_messages {
    const messages: Buffer[] = [];
    let residualMessage: Buffer = EMPTY_BUFFER;
    let requiredSize = CA_MSG_HEADER_SIZE;
    let isCorrupt = false;
    let offset = 0;

    while (offset < msg.length) {
        const extendedMessageHeader = isExtendedMessageHeader(msg, offset);
        const headerSize = extendedMessageHeader ? CA_EXT_MSG_HEADER_SIZE : CA_MSG_HEADER_SIZE;

        if (offset + headerSize > msg.length) {
            // header exceeds boundary
            residualMessage = msg.subarray(offset);
            requiredSize = headerSize;
            break;
        }

        const command = msg.readUInt16BE(offset + CA_MSG_HEADER_OFFSETS.command);
        const payloadSize = extendedMessageHeader ?
            msg.readUInt32BE(offset + CA_EXT_MSG_HEADER_OFFSETS.payloadSize) :
            msg.readUInt16BE(offset + CA_MSG_HEADER_OFFSETS.payloadSize);

        // With a wrong size we would wait for the rest of a message that does not exist.
        if (command > LAST_CA_COMMAND || payloadSize > MAX_PAYLOAD_SIZE) {
            isCorrupt = true;
            break;
        }

        if (offset + headerSize + payloadSize > msg.length) {
            // payload exceeds boundary
            residualMessage = msg.subarray(offset);
            requiredSize = headerSize + payloadSize;
            break;
        }

        messages.push(msg.subarray(offset, offset + headerSize + payloadSize));
        offset = offset + headerSize + payloadSize;
    }
    return { messages, residualMessage, requiredSize, isCorrupt };
}

/**
 * Split a message buffer to one or multiple PV Access messages
 * 
 * Each header tells the byte order of its own payload size.
 */
export function splitPvaMessage(msg: Buffer): type_split_messages {
    const messages: Buffer[] = [];
    let residualMessage: Buffer = EMPTY_BUFFER;
    let requiredSize = PVA_MSG_HEADER_SIZE;
    let isCorrupt = false;
    let offset = 0;

    while (offset < msg.length) {
        if (offset + PVA_MSG_HEADER_SIZE > msg.length) {
            // header exceeds boundary
            residualMessage = msg.subarray(offset);
            break;
        }

        // must start with the magic number and a version. Check it before the payload size is used: with a 
        // wrong size we would wait for the rest of a message that does not exist.
        if (msg[offset + PVA_MSG_HEADER_OFFSETS.magic] !== PVA_MAGIC || msg[offset + PVA_MSG_HEADER_OFFSETS.version] === 0) {
            isCorrupt = true;
            break;
        }

        // CONTROL message's payload size section is implemented with other info, not the payload size
        // its payload size is always 0
        const payloadSize = readPvaMessageType(msg, offset) === PVA_MESSAGE_TYPE.CONTROL ?
            0 : readPvaPayloadSize(msg, offset, readPvaEndian(msg, offset));

        if (payloadSize > MAX_PAYLOAD_SIZE) {
            isCorrupt = true;
            break;
        }

        if (offset + PVA_MSG_HEADER_SIZE + payloadSize > msg.length) {
            // payload exceeds boundary
            residualMessage = msg.subarray(offset);
            requiredSize = PVA_MSG_HEADER_SIZE + payloadSize;
            break;
        }

        messages.push(msg.subarray(offset, offset + PVA_MSG_HEADER_SIZE + payloadSize));
        offset = offset + PVA_MSG_HEADER_SIZE + payloadSize;
    }

    return { messages, residualMessage, requiredSize, isCorrupt };
}

function isExtendedMessageHeader(msg: Buffer, offset: number) {
    // the 2 bytes of the payload size, undefined after the end of the message
    return msg[offset + CA_MSG_HEADER_OFFSETS.payloadSize] === 0xff && msg[offset + CA_MSG_HEADER_OFFSETS.payloadSize + 1] === 0xff;
}

/**
 * Regular CA message can handle 64 kB payload, extended CA message can handle 4 GB payload
 */
export function generateCAHeader(command: number, payloadSize: number, dataType: number, dataCount: number, pararmeter1: number, pararmeter2: number) {
    // payloadSize >= 65535 Bytes and dataCount === 0
    const useExtendedHeader: boolean = payloadSize >= 0xFFFF || dataCount >= 0xFFFF;
    const requiredSize = useExtendedHeader ? CA_EXT_MSG_HEADER_SIZE : CA_MSG_HEADER_SIZE;
    const buffer = Buffer.alloc(requiredSize);

    if (!useExtendedHeader) {
        buffer.writeUInt16BE(command, CA_MSG_HEADER_OFFSETS.command);
        buffer.writeUInt16BE(payloadSize, CA_MSG_HEADER_OFFSETS.payloadSize);
        buffer.writeUInt16BE(dataType, CA_MSG_HEADER_OFFSETS.dataType);
        buffer.writeUInt16BE(dataCount, CA_MSG_HEADER_OFFSETS.dataCount);
        buffer.writeUInt32BE(pararmeter1, CA_MSG_HEADER_OFFSETS.parameter1);
        buffer.writeUInt32BE(pararmeter2, CA_MSG_HEADER_OFFSETS.parameter2);
    }
    else {
        buffer.writeUInt16BE(command, CA_EXT_MSG_HEADER_OFFSETS.command);
        buffer.writeUInt16BE(0xFFFF, 2);
        buffer.writeUInt16BE(dataType, CA_EXT_MSG_HEADER_OFFSETS.dataType);
        buffer.writeUInt16BE(0x0000, 6);
        buffer.writeUInt32BE(pararmeter1, CA_EXT_MSG_HEADER_OFFSETS.parameter1);
        buffer.writeUInt32BE(pararmeter2, CA_EXT_MSG_HEADER_OFFSETS.parameter2);
        buffer.writeUInt32BE(payloadSize, CA_EXT_MSG_HEADER_OFFSETS.payloadSize);
        buffer.writeUInt32BE(dataCount, CA_EXT_MSG_HEADER_OFFSETS.dataCount);
    }
    return buffer;
}

export const readCaHeader = (message: Buffer, bufferOffset: number = 0) => {
    const isExtended = isExtendedMessageHeader(message, bufferOffset);
    const offsets = isExtended ? CA_EXT_MSG_HEADER_OFFSETS : CA_MSG_HEADER_OFFSETS;
    return {
        command: message.readUInt16BE(bufferOffset + offsets.command),
        payloadSize: isExtended ? message.readUInt32BE(bufferOffset + offsets.payloadSize) : message.readUInt16BE(bufferOffset + offsets.payloadSize),
        dataType: message.readUInt16BE(bufferOffset + offsets.dataType),
        dataCount: isExtended ? message.readUInt32BE(bufferOffset + offsets.dataCount) : message.readUInt16BE(bufferOffset + offsets.dataCount),
        parameter1: message.readUInt32BE(bufferOffset + offsets.parameter1),
        parameter2: message.readUInt32BE(bufferOffset + offsets.parameter2),
        headerSize: isExtended ? CA_EXT_MSG_HEADER_SIZE : CA_MSG_HEADER_SIZE,
    };
}

/**
 * Generate a PVA application message from its payload.
 */
export function generatePvaMessage(command: PVA_COMMANDS, endian: ENDIAN, ...payload: Buffer[]): Buffer {
    const header = Buffer.alloc(PVA_MSG_HEADER_SIZE);
    header[PVA_MSG_HEADER_OFFSETS.magic] = PVA_MAGIC;
    header[PVA_MSG_HEADER_OFFSETS.version] = PVA_PROTOCOL_VERSION;
    // an application message, not segmented, from the client
    header[PVA_MSG_HEADER_OFFSETS.flags] = endian === ENDIAN.BIG ? 0x80 : 0x00;
    header[PVA_MSG_HEADER_OFFSETS.command] = command;
    setPayloadSizeInPvaHeader(header, payload.reduce((size, part) => size + part.length, 0), endian);
    return Buffer.concat([header, ...payload]);
}

export function setPayloadSizeInPvaHeader(header: Buffer, payloadSize: number, endian: ENDIAN) {
    writeUInt32(payloadSize, header, PVA_MSG_HEADER_OFFSETS.payloadSize, endian);
}


// used by printMsg()
const CA_COMMANDS_INV: Record<string, string> = {
    0x00: "CA_PROTO_VERSION",
    0x06: "CA_PROTO_SEARCH",
    0x0e: "CA_PROTO_NOT_FOUND",
    0x17: "CA_PROTO_ECHO",
    0x0d: "CA_PROTO_RSRV_IS_UP",
    0x11: "CA_REPEATER_CONFIRM",
    0x18: "CA_REPEATER_REGISTER",
    0x01: "CA_PROTO_EVENT_ADD",
    0x02: "CA_PROTO_EVENT_CANCEL",
    0x03: "CA_PROTO_READ",
    0x04: "CA_PROTO_WRITE",
    0x05: "CA_PROTO_SNAPSHOT",
    0x07: "CA_PROTO_BUILD",
    0x08: "CA_PROTO_EVENTS_OFF",
    0x09: "CA_PROTO_EVENTS_ON",
    0x0a: "CA_PROTO_READ_SYNC",
    0x0b: "CA_PROTO_ERROR",
    0x0c: "CA_PROTO_CLEAR_CHANNEL",
    0x0f: "CA_PROTO_READ_NOTIFY",
    0x10: "CA_PROTO_READ_BUILD",
    0x12: "CA_PROTO_CREATE_CHAN",
    0x13: "CA_PROTO_WRITE_NOTIFY",
    0x14: "CA_PROTO_CLIENT_NAME",
    0x15: "CA_PROTO_HOST_NAME",
    0x16: "CA_PROTO_ACCESS_RIGHTS",
    0x19: "CA_PROTO_SIGNAL",
    0x1a: "CA_PROTO_CREATE_CH_FAIL",
    0x1b: "CA_PROTO_SERVER_DISCONN",
};

// used by printMsg()
const PVA_APPLICATION_COMMANDS_INV: Record<string, string> = {
    0x00: "PVA_PROTO_BEACON",
    0x01: "PVA_PROTO_CONNECTION_VALIDATION",
    0X02: "PVA_PROTO_ECHO",
    0X03: "PVA_PROTO_SEARCH_REQUEST",
    0X04: "PVA_PROTO_SEARCH_RESPONSE",
    0X07: "PVA_PROTO_CREATE_CHANNEL",
    0X08: "PVA_PROTO_DESTROY_CHANNEL",
    0X09: "PVA_PROTO_CONNECTION_VALIDATED",
    0X0A: "PVA_PROTO_CHANNEL_GET",
    0X0B: "PVA_PROTO_CHANNEL_PUT",
    0X0C: "PVA_PROTO_CHANNEL_PUT_GET",
    0X0D: "PVA_PROTO_CHANNEL_MONITOR",
    0X0E: "PVA_PROTO_CHANNEL_ARRAY",
    0X0F: "PVA_PROTO_DESTROY_REQUEST",
    0X10: "PVA_PROTO_CHANNEL_REQUEST",
    0X11: "PVA_PROTO_GET_CHANNEL_TYPE_INTROSPECTION_DATA",
    0X12: "PVA_PROTO_MESSAGE",
    0X14: "PVA_PROTO_CHANNEL_RPC",
    0X15: "PVA_PROTO_CANCEL_REQUEST",
};

const PVA_CONTROL_COMMANDS_INV: Record<string, string> = {
    0X00: "PVA_PROTO_MARK_TOTAL_BYTE_SENT",
    0X01: "PVA_PROTO_ACK_TOTAL_BYTES_RECEIVED",
    0X02: "PVA_PROTO_SET_BYTE_ORDER",
    0X03: "PVA_PROTO_ECHO_REQUEST",
    0X04: "PVA_PROTO_ECHO_RESPONSE"
};

// used by printMsg()
const msgNames: Record<string, Record<string, string>> = {
    CA_PROTO_VERSION: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "Priority",
        dataCount: "Version",
        parameter1: "Reserved",
        parameter2: "Reserved",
    },
    CA_PROTO_SEARCH: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "Reply",
        dataCount: "Version",
        parameter1: "SearchID",
        parameter2: "SearchID",
    },
    CA_PROTO_NOT_FOUND: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "ReplyFlag",
        dataCount: "Version",
        parameter1: "SearchID",
        parameter2: "SearchID",
    },
    CA_PROTO_ECHO: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "Reserved",
        parameter2: "Reserved",
    },
    CA_PROTO_RSRV_IS_UP: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Version",
        dataCount: "ServerPort",
        parameter1: "BeaconID",
        parameter2: "Address",
    },
    CA_REPEATER_CONFIRM: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "Reserved",
        parameter2: "IPAddress",
    },
    CA_REPEATER_REGISTER: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "Reserved",
        parameter2: "IPAddress",
    },
    CA_PROTO_EVENT_ADD: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "DBRType",
        dataCount: "ElementNumber",
        parameter1: "ServerID",
        parameter2: "ClientSubscriptionID",
    },
    CA_PROTO_EVENT_CANCEL: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "DBRType",
        dataCount: "ElementNumber",
        parameter1: "ServerChannelID",
        parameter2: "ClientSubscriptionID",
    },
    CA_PROTO_READ: {
        command: "Command",
        payloadSize: "Obsolete",
        dataType: "Obsolete",
        dataCount: "Obsolete",
        parameter1: "Obsolete",
        parameter2: "Obsolete",
    },
    CA_PROTO_WRITE: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "DBRType",
        dataCount: "ElementNumber",
        parameter1: "ServerChannelID",
        parameter2: "ClientIOID",
    },
    CA_PROTO_SNAPSHOT: {
        command: "Command",
        payloadSize: "Obsolete",
        dataType: "Obsolete",
        dataCount: "Obsolete",
        parameter1: "Obsolete",
        parameter2: "Obsolete",
    },
    CA_PROTO_BUILD: {
        command: "Command",
        payloadSize: "Obsolete",
        dataType: "Obsolete",
        dataCount: "Obsolete",
        parameter1: "Obsolete",
        parameter2: "Obsolete",
    },
    CA_PROTO_EVENTS_OFF: {
        command: "Command",
        payloadSize: "Obsolete",
        dataType: "Obsolete",
        dataCount: "Obsolete",
        parameter1: "Obsolete",
        parameter2: "Obsolete",
    },
    CA_PROTO_EVENTS_ON: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "Reserved",
        parameter2: "Reserved",
    },
    CA_PROTO_READ_SYNC: {
        command: "Command",
        payloadSize: "Obsolete",
        dataType: "Obsolete",
        dataCount: "Obsolete",
        parameter1: "Obsolete",
        parameter2: "Obsolete",
    },
    CA_PROTO_ERROR: {
        command: "Command",
        payloadSize: "ErrorHeaderSize",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "ClientChannelID",
        parameter2: "ErrorStatusCode(ECA)",
    },
    CA_PROTO_CLEAR_CHANNEL: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "ServerChannelID",
        parameter2: "ClientChannelID",
    },
    CA_PROTO_READ_NOTIFY: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "DBRType",
        dataCount: "ElementNumber",
        parameter1: "ServerChannelID",
        parameter2: "ClientIOID",
    },
    CA_PROTO_READ_BUILD: {
        command: "Command",
        payloadSize: "Obsolete",
        dataType: "Obsolete",
        dataCount: "Obsolete",
        parameter1: "Obsolete",
        parameter2: "Obsolete",
    },
    CA_PROTO_CREATE_CHAN: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "ClientChannelID",
        parameter2: "CAVersion",
    },
    CA_PROTO_WRITE_NOTIFY: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "DBRType",
        dataCount: "ElementNumber",
        parameter1: "ServerChannelID",
        parameter2: "ClientIOID",
    },
    CA_PROTO_CLIENT_NAME: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "Reserved",
        parameter2: "Reserved",
    },
    CA_PROTO_HOST_NAME: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "Reserved",
        parameter2: "Reserved",
    },
    CA_PROTO_ACCESS_RIGHTS: {
        command: "Command",
        payloadSize: "PayloadSize",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "ClientChannelID",
        parameter2: "AccessRight",
    },
    CA_PROTO_SIGNAL: {
        command: "Command",
        payloadSize: "Obsolete",
        dataType: "Obsolete",
        dataCount: "Obsolete",
        parameter1: "Obsolete",
        parameter2: "Obsolete",
    },
    CA_PROTO_CREATE_CH_FAIL: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "ClientChannelID",
        parameter2: "Reserved",
    },
    CA_PROTO_SERVER_DISCONN: {
        command: "Command",
        payloadSize: "Reserved",
        dataType: "Reserved",
        dataCount: "Reserved",
        parameter1: "ClientChannelID",
        parameter2: "Reserved",
    },
};

/**
 * Print a CA or PVA message, only for the log levels "trace" and "debug".
 */
export const printMsg = (msg: Buffer, info: Record<string, any>, sendOrReceive: string) => {
    if (GlobalMethods.logLevel >= type_log_levels.info) {
        return;
    }
    if (msg[0] === PVA_MAGIC) {
        printPvaMsg(msg, info, sendOrReceive);
    } else {
        printCaMsg(msg, info, sendOrReceive);
    }
}

const printCaMsg = (msg: Buffer, info: Record<string, any>, sendOrReceive: string) => {
    if (msg.length < CA_MSG_HEADER_SIZE) {
        console.log(`Unknown packet: ${msg.toString("hex")}`, info);
        return;
    }
    try {
        const msgStr = msg.toString("hex");
        const command = msg.readUInt16BE(CA_MSG_HEADER_OFFSETS.command);
        const commandName = CA_COMMANDS_INV[command.toString()];
        if (commandName === undefined) {
            throw new Error(`Cannot find command name for command ${command}`);
        }

        let tmp: Record<string, any> = {};
        let jj = 1;
        for (let ii in CA_MSG_HEADER_OFFSETS) {
            let name = msgNames[commandName][ii];
            if (name === "Reserved") {
                name = name + jj.toString();
                jj = jj + 1;
            }

            if (ii === "command") {
                tmp[name] = commandName;
            } else {
                // 2 character corresponds to 1 hex digit
                tmp[name] = msgStr.slice(2 * CA_MSG_HEADER_OFFSETS[ii], 2 * (CA_MSG_HEADER_OFFSETS[ii] + CA_MSG_HEADER_SIZES[ii]));
            }
        }
        console.log("");
        console.log("-- Package begins (CA) -- ");
        console.log(new Date(Date.now()).toISOString());
        console.log(sendOrReceive, ":", info);
        console.log(tmp);
        if (msgStr.length > CA_MSG_HEADER_SIZE * 2) {
            console.log("Payload:");
            console.log(msgStr.slice(CA_MSG_HEADER_SIZE * 2));
        }
        console.log("-- Package ends -- ");
        console.log("");
    } catch (e) {
        GlobalMethods.errorLog(`UDP message "${msg}" not recognized.`);
        GlobalMethods.errorLog(e);
    }
};

const printPvaMsg = (msg: Buffer, info: Record<string, any>, sendOrReceive: string) => {
    let tmp: Record<string, any> = {};
    tmp["version"] = msg[1];
    const msgType = (msg[2] & 0x01) === 0 ? "Application message" : "Control message";
    const msgSource = (msg[2] & 0x40) === 0 ? "Sent by client" : "Sent by server";
    const endianess = (msg[2] & 0x80) === 0 ? "Little endian" : "Big endian";
    const commandValue = msg[3];
    let command = "";
    if (msgType === "Application message") {
        command = PVA_APPLICATION_COMMANDS_INV[commandValue.toString()];
    } else {
        command = PVA_CONTROL_COMMANDS_INV[commandValue.toString()];
    }

    const payloadSize = endianess === "Little endian" ? readUInt32(msg, 4, ENDIAN.LITTLE) : readUInt32(msg, 4, ENDIAN.BIG);
    tmp["message type"] = msgType;
    tmp["message source"] = msgSource;
    tmp["endianness"] = endianess;
    tmp["command"] = command;
    tmp["payload size"] = payloadSize + " Bytes";


    console.log("");
    console.log("-- Package begins (PV Access) -- ");
    console.log(new Date(Date.now()).toISOString());
    console.log(sendOrReceive, ":", info);
    console.log(tmp);
    if (payloadSize > 0) {
        console.log("Payload:");
        console.log(msg.subarray(PVA_MSG_HEADER_SIZE));
    }
    console.log("-- Package ends -- ");
    console.log("");

}

// --------------- others ----------------

export const isPowerOfTwo = (n: number) => n > 0 && (n & (n - 1)) === 0;

export function ipv4ToIpv6HexArray(ipv4: string) {
    // Split the IPv4 address into its octets
    const octets = ipv4.split('.').map(Number);

    // Define the IPv4-mapped IPv6 prefix: `::ffff:`
    const ipv6Prefix = [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff];

    // Add the IPv4 address in hexadecimal format
    const ipv6Address = [
        ...ipv6Prefix,
        ...octets  // Append the IPv4 octets directly as they are in decimal
    ];

    return ipv6Address;
}


/**
 * Convert a 16-byte number array to a IPv4 or IPv6 address represeted by a string.
 * 
 * @returns {string} the IPv4 or IPv6 address string
 */
export function ipv6NumberArrayToString(hexArray: number[]) {
    let isIpv4 = true;
    for (let ii = 0; ii < 12; ii++) {
        const val = hexArray[ii];
        if (ii < 10 && val === 0) {
        } else if ((ii === 10 || ii === 11) && val === 0xff) {

        } else {
            isIpv4 = false;
            break;
        }
    }

    if (isIpv4) {
        const a = hexArray[12];
        const b = hexArray[13];
        const c = hexArray[14];
        const d = hexArray[15];
        return `${a}.${b}.${c}.${d}`;
    } else {
        const ipv6Buffer = Buffer.from(hexArray);
        const parts = [];
        for (let i = 0; i < ipv6Buffer.length; i += 2) {
            parts.push(ipv6Buffer.readUInt16BE(i).toString(16));
        }
        // only one group of zeros can be left out
        return parts.join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
    }
}

// --------------- read PVA message header info ---------------------

export function readPvaCommand(message: Buffer, offset: number) {
    const command = readUInt8(message, offset + PVA_MSG_HEADER_OFFSETS.command, PVA_ENDIAN);
    return command;
}


export function readPvaFlags(message: Buffer, offset: number) {
    const flags = readUInt8(message, offset + PVA_MSG_HEADER_OFFSETS.flags, PVA_ENDIAN);
    return flags;
}

export function readPvaMessageType(message: Buffer, offset: number) {
    const flags = readPvaFlags(message, offset);
    const messageType = flags & 0x01;
    if (messageType === 0) {
        return PVA_MESSAGE_TYPE.APPLICATION;
    } else {
        return PVA_MESSAGE_TYPE.CONTROL;
    }
}

export function readPvaSegmentation(message: Buffer, offset: number) {
    const flags = readPvaFlags(message, offset);
    const segmentation = (flags >> 4) & 0x03;
    if (segmentation === 0x00) {
        return PVA_MESSAGE_SEGMENT_TYPE.NOT_SEGMENT;
    } else if (segmentation === 0x01) {
        return PVA_MESSAGE_SEGMENT_TYPE.FIRST;
    } else if (segmentation === 0x02) {
        return PVA_MESSAGE_SEGMENT_TYPE.LAST;
    } else if (segmentation === 0x03) {
        return PVA_MESSAGE_SEGMENT_TYPE.MIDDLE;
    } else {
        return PVA_MESSAGE_SEGMENT_TYPE.NOT_SEGMENT;
    }
}


export function readPvaEndian(message: Buffer, offset: number) {
    const flags = readPvaFlags(message, offset);
    const endian = (flags >> 7) & 0x01;
    if (endian === 1) {
        return ENDIAN.BIG;
    } else {
        return ENDIAN.LITTLE;
    }
}


export function readPvaPayloadSize(message: Buffer, offset: number, endian: ENDIAN) {
    const payloadSize = readUInt32(message, offset + PVA_MSG_HEADER_OFFSETS.payloadSize, endian);
    return payloadSize;
}


