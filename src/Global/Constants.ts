import { ENDIAN } from "../PvaData/PvaMethods";

/**
 * A larger size in a header of a CA or PVA message is taken for an error.
 */
export const MAX_PAYLOAD_SIZE = 1 << 30;

// ---------------------------- PVA ---------------------------------

export const PVA_PROTOCOL_VERSION = 2;

export enum PVA_MESSAGE_TYPE {
    APPLICATION,
    CONTROL,
};

export enum PVA_MESSAGE_SEGMENT_TYPE {
    NOT_SEGMENT,
    FIRST,
    LAST,
    MIDDLE,
};

export const PVA_ENDIAN = ENDIAN.LITTLE;

export enum PVA_COMMANDS {
    PVA_PROTO_BEACON = 0x00,
    PVA_PROTO_CONNECTION_VALIDATION = 0x01,
    PVA_PROTO_ECHO = 0x02,
    PVA_PROTO_SEARCH_REQUEST = 0x03,
    PVA_PROTO_SEARCH_RESPONSE = 0x04,
    PVA_PROTO_CREATE_CHANNEL = 0x07,
    PVA_PROTO_DESTROY_CHANNEL = 0x08,
    PVA_PROTO_CONNECTION_VALIDATED = 0x09,
    PVA_PROTO_CHANNEL_GET = 0x0a,
    PVA_PROTO_CHANNEL_PUT = 0x0b,
    PVA_PROTO_CHANNEL_PUT_GET = 0x0c,
    PVA_PROTO_CHANNEL_MONITOR = 0x0d,
    PVA_PROTO_CHANNEL_ARRAY = 0x0e,
    PVA_PROTO_DESTROY_REQUEST = 0x0f,
    PVA_PROTO_CHANNEL_PROCESS = 0x10,
    PVA_PROTO_GET_INTROSPECTION_TYPE = 0x11,
    PVA_PROTO_MESSAGE = 0x12,
    PVA_PROTO_CHANNEL_RPC = 0x14,
    PVA_PROTO_CANCEL_REQUEST = 0x15,
    PVA_PROTO_ORIGIN_TAG = 0x16,
    PVA_PROTO_MARK_TOTAL_BYTES_SENT = 0x00,
    PVA_PROTO_ACK_TOTAL_BYTES_RECEIVED = 0x01,
    PVA_PROTO_SET_BYTE_ORDER = 0x02,
    PVA_PROTO_ECHO_REQUEST = 0x03,
    PVA_PROTO_ECHO_RESPONSE = 0x04,
};


export const PVA_MSG_HEADER_SIZE: number = 8;

export enum PVA_MSG_HEADER_OFFSETS {
    magic = 0,
    version = 1,
    flags = 2,
    command = 3,
    payloadSize = 4,
};

// ---------------------------- CA ----------------------------------

/**
 * CAC (client) protocol minor revision (implemented by this library).
 */
export const CA_MINOR_PROTOCOL_REVISION = 13;

// ------------------- message header -----------------------

// bytes
export const CA_MSG_HEADER_SIZE: number = 16;
export const CA_EXT_MSG_HEADER_SIZE: number = 24;

export const CA_MSG_HEADER_OFFSETS: Record<string, number> = {
    command: 0,
    payloadSize: 2,
    dataType: 4,
    dataCount: 6,
    parameter1: 8,
    parameter2: 12,
};

export const CA_MSG_HEADER_SIZES: Record<string, number> = {
    command: 2,
    payloadSize: 2,
    dataType: 2,
    dataCount: 2,
    parameter1: 4,
    parameter2: 4,
};

export const CA_EXT_MSG_HEADER_OFFSETS: Record<string, number> = {
    command: 0,
    dataType: 4,
    parameter1: 8,
    parameter2: 12,
    payloadSize: 16,
    dataCount: 20,
};

// ------------------ CA commands ----------------

export const CA_COMMANDS: Record<string, number> = {
    CA_PROTO_VERSION: 0x00,
    CA_PROTO_SEARCH: 0x06,
    CA_PROTO_NOT_FOUND: 0x0e,
    CA_PROTO_ECHO: 0x17,
    CA_PROTO_RSRV_IS_UP: 0x0d,
    CA_REPEATER_CONFIRM: 0x11,
    CA_REPEATER_REGISTER: 0x18,
    CA_PROTO_EVENT_ADD: 0x01,
    CA_PROTO_EVENT_CANCEL: 0x02,
    CA_PROTO_READ: 0x03,
    CA_PROTO_WRITE: 0x04,
    CA_PROTO_SNAPSHOT: 0x05,
    CA_PROTO_BUILD: 0x07,
    CA_PROTO_EVENTS_OFF: 0x08,
    CA_PROTO_EVENTS_ON: 0x09,
    CA_PROTO_READ_SYNC: 0x0a,
    CA_PROTO_ERROR: 0x0b,
    CA_PROTO_CLEAR_CHANNEL: 0x0c,
    CA_PROTO_READ_NOTIFY: 0x0f,
    CA_PROTO_READ_BUILD: 0x10,
    CA_PROTO_CREATE_CHAN: 0x12,
    CA_PROTO_WRITE_NOTIFY: 0x13,
    CA_PROTO_CLIENT_NAME: 0x14,
    CA_PROTO_HOST_NAME: 0x15,
    CA_PROTO_ACCESS_RIGHTS: 0x16,
    CA_PROTO_SIGNAL: 0x19,
    CA_PROTO_CREATE_CH_FAIL: 0x1a,
    CA_PROTO_SERVER_DISCONN: 0x1b,
};