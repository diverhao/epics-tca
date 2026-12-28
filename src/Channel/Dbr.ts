import { Channel_DBR_TYPES, type_dbr_meta, type_dbr_value } from "./Channel";
import { dbrStructs, type_dbr_meta_field } from "./DbrStruct";
import { readCaHeader } from "../Global/GlobalMethods";

const ENUM_STATES = 16;
const ENUM_STRING_SIZE = 26;

/** Read a text of a fixed size that may end earlier with 0 */
const readText = (buffer: Buffer, offset: number, size: number): string => {
    const end = buffer.indexOf(0, offset);
    return buffer.toString("utf8", offset, end === -1 || end > offset + size ? offset + size : end);
}

function readMetaField(payload: Buffer, { type, size, offset }: type_dbr_meta_field): number | string | string[] {
    switch (type) {
        case "int":
            return payload.readIntBE(offset, size);
        case "uint":
            return payload.readUIntBE(offset, size);
        // a limit is NaN when it is not defined in the record
        case "float":
            return payload.readFloatBE(offset);
        case "double":
            return payload.readDoubleBE(offset);
        case "string":
            return readText(payload, offset, size);
        case "string[]":
            return Array.from({ length: ENUM_STATES }, (_, index) => readText(payload, offset + index * ENUM_STRING_SIZE, ENUM_STRING_SIZE - 1));
    }
}

/**
 * Convert an input to a number. A text must be a number as a whole: a server refuses "12abc", so it must not be written as 12.
 * 
 * @throws when it is not a number
 */
function toNumber(input: number | string): number {
    if (typeof input === "number") {
        return input;
    }
    const value = input.trim() === "" ? NaN : Number(input);
    if (!Number.isFinite(value)) {
        throw new Error(`Fail to parse "${input}" to number.`);
    }
    return value;
}

/**
 * Convert an input to an integer, without the digits after the decimal point.
 * 
 * @throws when it is not a finite number
 */
function toInteger(input: number | string): number {
    const value = Math.trunc(toNumber(input));
    if (!Number.isFinite(value)) {
        throw new Error(`${input} is not an integer.`);
    }
    return value;
}

/**
 * Represent the DBR type data defined in
 * https://epics.anl.gov/base/R3-16/0-docs/CAproto/index.html#payload-data-types
 * 
 * Each Channel object has one such object representing the **most recent** DBR type data for
 * this Channel that comes from caget and camonitor.
 */
export class Dbr {
    // meta data, dbr type dependent
    // e.g. DBR_SHORT has no meta data, 
    //      DBR_TIME_CHAR has status, severity, secondsSinceEpoch, and nanoSeconds
    //      DBR_GR_SHORT has status, severity, units, upper_display_limit, and more
    //      DBR_GR_ENUM has status, severity, number_of_string_used and strings
    private meta: type_dbr_meta = {};
    // channel value, cannot be undefined
    private value: type_dbr_value = [];

    /**
     * Take over the data of a CA_PROTO_READ_NOTIFY or CA_PROTO_EVENT_ADD message.
     * 
     * @throws when the data cannot be decoded
     */
    decodeMessage(message: Buffer) {
        const { headerSize, payloadSize, dataType, dataCount } = readCaHeader(message);
        this.decodeBuffer(message.subarray(headerSize, headerSize + payloadSize), dataType, dataCount);
    }

    /**
     * Convert the **payload** buffer data from CA server to local type data
     * 
     * @param {Buffer} payload It contains the meta data and value data
     * 
     * @param {Channel_DBR_TYPES} dbrType The DBR type of the payload buffer
     *                                    
     * @param {number} valueCount The number of values
     * 
     * @throws when the data cannot be decoded
     */
    decodeBuffer(payload: Buffer, dbrType: Channel_DBR_TYPES, valueCount: number) {
        if (payload.length % 8 !== 0) {
            throw new Error(`Payload size must be multiple of 8`);
        }
        const struct = dbrStructs[dbrType];
        if (struct === undefined) {
            throw new Error(`No such DBR type ${dbrType}`);
        }

        const meta: Record<string, number | string | string[]> = {};
        for (const field of struct.meta) {
            meta[field.name] = readMetaField(payload, field);
        }

        const value = this.decodeValues(payload, dbrType, valueCount);
        this.value = value.length === 1 ? value[0] : value;
        this.meta = meta;
    }

    private decodeValues(payload: Buffer, dbrType: Channel_DBR_TYPES, count: number): number[] | string[] {
        const { type, size, offset } = dbrStructs[dbrType].value;
        if (offset + size * count > payload.length) {
            throw new Error(`Payload of ${payload.length} bytes is too short for ${count} values of DBR type ${dbrType}`);
        }
        if (type === "string") {
            return Array.from({ length: count }, (_, index) => readText(payload, offset + index * size, size));
        }
        const values: number[] = [];
        const end = offset + size * count;
        // one plain loop for each type, large waveforms take most of the time here
        if (type === "double") {
            for (let position = offset; position < end; position += size) {
                values.push(payload.readDoubleBE(position));
            }
        } else if (type === "float") {
            for (let position = offset; position < end; position += size) {
                values.push(payload.readFloatBE(position));
            }
        } else if (type === "int") {
            for (let position = offset; position < end; position += size) {
                values.push(payload.readIntBE(position, size));
            }
        } else {
            for (let position = offset; position < end; position += size) {
                values.push(payload.readUIntBE(position, size));
            }
        }
        return values;
    }

    /**
     * A static method to create payload buffer for CA_PROTO_WRITE and CA_PROTO_WRITE_NOTIFY
     * 
     * The payload is encoded to a basic type:
     *  - DBR_STRING: a 40-byte data chunk
     *  - DBR_INT: a 2-byte number
     *  - DBR_FLOAT: a 4-byte number represented by IEEE-754
     *  - DBR_ENUM: a 2-byte number, not negative
     *  - DBR_CHAR: a 1-byte number. The server uses the same type for signed and unsigned records, so -128 to 255 is accepted.
     *  - DBR_LONG: a 4-byte number
     *  - DBR_DOUBLE: an 8-byte number represented by IEEE-754
     * 
     * @param {type_dbr_value} value Value we want to write
     * 
     * @param {Channel_DBR_TYPES} dbrType The DBR type we want to send out, 0 - 6
     * 
     * @returns {Buffer} The payload buffer, padded to multiple of 8
     * 
     * @throws when the value is not a number or string, or an array of one of them.
     *         when the array is empty.
     *         when the DBR type is invalid.
     *         when a value cannot be converted to a number, or does not fit in the DBR type.
     */
    static encodeBuffer(value: type_dbr_value, dbrType: Channel_DBR_TYPES): Buffer {
        const values: (number | string)[] = Array.isArray(value) ? value : [value];
        if (values.length === 0) {
            throw new Error(`Array type value should be a non-empty`);
        }
        const inputType = typeof values[0];
        if (inputType !== "number" && inputType !== "string") {
            throw new Error(`Input value's element must be number or string`);
        }
        if (values.some(element => typeof element !== inputType)) {
            throw new Error("Input value array must be in same type");
        }

        if (!(dbrType >= Channel_DBR_TYPES.DBR_STRING && dbrType <= Channel_DBR_TYPES.DBR_DOUBLE)) {
            throw new Error(`DBR type ${dbrType} is invalid`);
        }

        const { size } = dbrStructs[dbrType].value;
        const buffer = Buffer.alloc(Math.ceil(size * values.length / 8) * 8);
        const writeValue = Dbr.getValueWriter(dbrType, buffer);
        values.forEach((element, index) => writeValue(element, index * size));
        return buffer;
    }

    /**
     * The functions of Buffer throw when a number is out of range.
     */
    private static getValueWriter(dbrType: Channel_DBR_TYPES, buffer: Buffer): (value: number | string, offset: number) => void {
        switch (dbrType) {
            case Channel_DBR_TYPES.DBR_STRING:
                // The buffer is filled with 0, and the last byte must stay 0. Buffer.write() does not write a part of a character.
                return (value, offset) => buffer.write(`${value}`, offset, dbrStructs[dbrType].value.size - 1, "utf8");
            case Channel_DBR_TYPES.DBR_SHORT:
                return (value, offset) => buffer.writeInt16BE(toInteger(value), offset);
            case Channel_DBR_TYPES.DBR_FLOAT:
                // it writes Infinity (0x7f800000) if the element overflows
                return (value, offset) => buffer.writeFloatBE(toNumber(value), offset);
            case Channel_DBR_TYPES.DBR_ENUM:
                return (value, offset) => buffer.writeUInt16BE(toInteger(value), offset);
            case Channel_DBR_TYPES.DBR_CHAR:
                return (value, offset) => {
                    const integer = toInteger(value);
                    if (integer < 0) {
                        buffer.writeInt8(integer, offset);
                    } else {
                        buffer.writeUInt8(integer, offset);
                    }
                };
            case Channel_DBR_TYPES.DBR_LONG:
                return (value, offset) => buffer.writeInt32BE(toInteger(value), offset);
            default:
                return (value, offset) => buffer.writeDoubleBE(toNumber(value), offset);
        }
    }

    /**
     * Get the meta data of this Dbr object.
     * 
     * @returns {type_dbr_meta} hard copy of the meta data in Dbr object
     */
    getMeta(): type_dbr_meta {
        const { strings } = this.meta;
        return strings === undefined ? { ...this.meta } : { ...this.meta, strings: [...strings] };
    }

    /**
     * Get the value of this Dbr object.
     * 
     * @returns {type_dbr_value} hard copy of the value in Dbr object
     */
    getValue(): type_dbr_value {
        return Array.isArray(this.value) ? this.value.slice() : this.value;
    }
}
