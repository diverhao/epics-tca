import { SIZE_TYPE } from "./PvaData_typeEncoding";

export enum ENDIAN {
    LITTLE,
    BIG,
}


// -------------------------- size ----------------------------------

/**
 * First byte of a size that does not fit in one byte, a uint32 follows.
 */
const LONG_SIZE_PREFIX = 0xfe;

/**
 * A single byte in the place of a size. It means "nothing": a union without a selected member,
 * or a null string from a Java server. It is not a size.
 */
export const NULL_SIZE = 0xff;

/**
 * Create a buffer that encodes a size
 * 
 * A size below 254 takes 1 byte, any other size takes 0xfe and a uint32. With SIZE_TYPE.unsigned_short it takes 2 bytes.
 * 
 * @throws when the size is not an integer, or when it is negative or too large
 */
export const createSizeBuffer = (size: number, endian: ENDIAN, sizeType: SIZE_TYPE | undefined): Buffer => {
    const maxSize = sizeType === SIZE_TYPE.unsigned_short ? 0xffff : 0xffffffff;
    if (!Number.isInteger(size) || size < 0 || size > maxSize) {
        throw new Error(`Failed to encode size ${size}`);
    }
    if (sizeType === SIZE_TYPE.unsigned_short) {
        const buffer = Buffer.alloc(2);
        writeUInt16(size, buffer, 0, endian);
        return buffer;
    }
    if (size < LONG_SIZE_PREFIX) {
        return Buffer.from([size]);
    }
    const buffer = Buffer.alloc(5);
    writeUInt8(LONG_SIZE_PREFIX, buffer, 0, endian);
    writeUInt32(size, buffer, 1, endian);
    return buffer;
}

/**
 * Read a size. The type decoder and the data decoder use this function, each of them keeps its own offset.
 * 
 * @param {SIZE_TYPE | undefined} sizeType In PVA protocol, normally a size is encoded as a "size".
 *                                         However, some sizes are encoded as "unsigned short".
 *                                         If undefined, it is decoded as a "size"
 * 
 * @returns the size, and the offset of the first byte after it
 * 
 * @throws when the buffer ends inside the size, or when there is a "null" instead of a size
 */
export const readSize = (buffer: Buffer, offset: number, endian: ENDIAN, sizeType: SIZE_TYPE | undefined): { size: number, nextOffset: number } => {
    if (sizeType === SIZE_TYPE.unsigned_short) {
        return { size: readUInt16(buffer, offset, endian), nextOffset: offset + 2 };
    }
    const firstByte = readUInt8(buffer, offset, endian);
    if (firstByte === NULL_SIZE) {
        throw new Error(`Invalid PVA size prefix 0xff at offset ${offset}`);
    }
    if (firstByte === LONG_SIZE_PREFIX) {
        return { size: readUInt32(buffer, offset + 1, endian), nextOffset: offset + 5 };
    }
    return { size: firstByte, nextOffset: offset + 1 };
};

/**
 * Throw if the buffer does not contain "length" bytes after the offset.
 * 
 * Buffer.toString() and Buffer.subarray() simply return less when the buffer is too short.
 */
export const checkRemainingBytes = (buffer: Buffer, offset: number, length: number) => {
    if (offset + length > buffer.length) {
        throw new Error(`PVA message is too short: ${length} bytes expected at offset ${offset}, ${buffer.length - offset} available`);
    }
}

/**
 * Read a string: its size in bytes, then the UTF-8 text.
 * 
 * pvAccessJava sends a null string as the single byte 0xff, it is read as an empty string.
 * 
 * @returns the string, and the offset of the first byte after it
 * 
 * @throws when the buffer ends inside the string
 */
export const readString = (buffer: Buffer, offset: number, endian: ENDIAN, sizeType: SIZE_TYPE | undefined): { text: string, nextOffset: number } => {
    if (sizeType !== SIZE_TYPE.unsigned_short && buffer[offset] === NULL_SIZE) {
        return { text: "", nextOffset: offset + 1 };
    }
    const { size, nextOffset } = readSize(buffer, offset, endian, sizeType);
    checkRemainingBytes(buffer, nextOffset, size);
    return { text: buffer.toString("utf-8", nextOffset, nextOffset + size), nextOffset: nextOffset + size };
}


// ---------------------------- fields ------------------------------

/**
 * Add a field to a type or to data. Its name comes from the server, it can also be "__proto__": a normal assignment would not
 * add this one, and all fields behind it would have wrong values and wrong numbers.
 */
export const setField = (record: Record<string, any>, name: string, value: any) => {
    if (name === "__proto__") {
        Object.defineProperty(record, name, { value, writable: true, enumerable: true, configurable: true });
    } else {
        record[name] = value;
    }
}


// ------------------- write number to buffer -----------------------

export const writeDouble = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    if (endian === ENDIAN.BIG) {
        buffer.writeDoubleBE(num, offset);
    } else {
        buffer.writeDoubleLE(num, offset);
    }
};

export const writeFloat = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    if (endian === ENDIAN.BIG) {
        buffer.writeFloatBE(num, offset);
    } else {
        buffer.writeFloatLE(num, offset);
    }
};

export const writeInt8 = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    buffer.writeInt8(num, offset);
};

export const writeUInt8 = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    buffer.writeUInt8(num, offset);
};

export const writeInt16 = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    if (endian === ENDIAN.BIG) {
        buffer.writeInt16BE(num, offset);
    } else {
        buffer.writeInt16LE(num, offset);
    }
};

export const writeUInt16 = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    if (endian === ENDIAN.BIG) {
        buffer.writeUInt16BE(num, offset);
    } else {
        buffer.writeUInt16LE(num, offset);
    }
};


export const writeInt32 = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    if (endian === ENDIAN.BIG) {
        buffer.writeInt32BE(num, offset);
    } else {
        buffer.writeInt32LE(num, offset);
    }
};

export const writeUInt32 = (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
    if (endian === ENDIAN.BIG) {
        buffer.writeUInt32BE(num, offset);
    } else {
        buffer.writeUInt32LE(num, offset);
    }
};

/** A larger number is already rounded, the server would get another integer than the one that was meant. */
const requireExactInteger = (num: number) => {
    if (Math.abs(num) > Number.MAX_SAFE_INTEGER) {
        throw new Error(`${num} is not exact enough for a 64-bit integer`);
    }
};

export const writeInt64 = (num: number | bigint, buffer: Buffer, offset: number, endian: ENDIAN) => {
    // Buffer.writeBigInt64BE only accepts bigint, and we cannot convert a floating number to bigint
    if (typeof num === "number") {
        requireExactInteger(num);
        if (num < 0) {
            if (Math.abs(Math.floor(num) - num) < 0.0000001) { // for integer input, like -42 --> -42
                num = BigInt(Math.floor(num));
            } else {
                num = BigInt(Math.floor(num) + 1); // non-integer input, like -42.5 --> -42
            }
        } else {
            num = BigInt(Math.floor(num));
        }
    }

    if (endian === ENDIAN.BIG) {
        buffer.writeBigInt64BE(num, offset);
    } else {
        buffer.writeBigInt64LE(num, offset);
    }
};

export const writeUInt64 = (num: number | bigint, buffer: Buffer, offset: number, endian: ENDIAN) => {
    // Buffer.writeBigUInt64BE only accepts bigint, and we cannot convert a floating number to bigint
    if (typeof num === "number") {
        requireExactInteger(num);
        num = BigInt(Math.floor(num));
    }
    if (endian === ENDIAN.BIG) {
        buffer.writeBigUInt64BE(num, offset);
    } else {
        buffer.writeBigUInt64LE(num, offset);
    }
};

export const writeBoolean = (value: boolean, buffer: Buffer, offset: number, endian: ENDIAN) => {
    buffer.writeUInt8(value ? 1 : 0, offset);
};

// -------------------- read number from buffer ---------------------
// All of them throw when the buffer is too short.

export const readDouble = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readDoubleBE(offset) : buffer.readDoubleLE(offset);

export const readFloat = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readFloatBE(offset) : buffer.readFloatLE(offset);

export const readInt8 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    buffer.readInt8(offset);

export const readUInt8 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    buffer.readUInt8(offset);

export const readInt16 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readInt16BE(offset) : buffer.readInt16LE(offset);

export const readUInt16 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readUInt16BE(offset) : buffer.readUInt16LE(offset);

export const readInt32 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readInt32BE(offset) : buffer.readInt32LE(offset);

export const readUInt32 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readUInt32BE(offset) : buffer.readUInt32LE(offset);

export const readInt64 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readBigInt64BE(offset) : buffer.readBigInt64LE(offset);

export const readUInt64 = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    endian === ENDIAN.BIG ? buffer.readBigUInt64BE(offset) : buffer.readBigUInt64LE(offset);

export const readBoolean = (buffer: Buffer, offset: number, endian: ENDIAN) =>
    buffer.readUInt8(offset) !== 0;

// ----------------- numbers and booleans, scalar or array -----------------

/**
 * The Buffer methods write NaN as 0 to an integer, refuse it instead.
 */
const refuseNaN = (write: (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => void) =>
    (num: number, buffer: Buffer, offset: number, endian: ENDIAN) => {
        if (Number.isNaN(num)) {
            throw new Error("NaN cannot be written to an integer");
        }
        write(num, buffer, offset, endian);
    };

/**
 * How one number or boolean is stored in a buffer: its size in bytes, its reader and its writer
 */
export const elementFormats = {
    double: { size: 8, read: readDouble, write: writeDouble },
    float: { size: 4, read: readFloat, write: writeFloat },
    int8: { size: 1, read: readInt8, write: refuseNaN(writeInt8) },
    uint8: { size: 1, read: readUInt8, write: refuseNaN(writeUInt8) },
    int16: { size: 2, read: readInt16, write: refuseNaN(writeInt16) },
    uint16: { size: 2, read: readUInt16, write: refuseNaN(writeUInt16) },
    int32: { size: 4, read: readInt32, write: refuseNaN(writeInt32) },
    uint32: { size: 4, read: readUInt32, write: refuseNaN(writeUInt32) },
    int64: { size: 8, read: readInt64, write: writeInt64 },
    uint64: { size: 8, read: readUInt64, write: writeUInt64 },
    boolean: { size: 1, read: readBoolean, write: writeBoolean },
};

export type type_elementReader<T> = { size: number, read: (buffer: Buffer, offset: number, endian: ENDIAN) => T };

export type type_elementWriter<T> = { size: number, write: (value: T, buffer: Buffer, offset: number, endian: ENDIAN) => void };

/**
 * Read consecutive elements to a plain array.
 * 
 * The length is checked only once and the elements are read in a plain loop, because an image
 * has millions of elements and this blocks the program.
 * 
 * @throws when the buffer ends before the last element
 */
export const readElements = <T>(buffer: Buffer, offset: number, count: number, { size, read }: type_elementReader<T>, endian: ENDIAN): T[] => {
    checkRemainingBytes(buffer, offset, count * size);
    const result: T[] = [];
    for (let ii = 0; ii < count; ii++) {
        result.push(read(buffer, offset + ii * size, endian));
    }
    return result;
};

/**
 * Create a buffer with the elements of an array, without the number of elements.
 * 
 * @throws when the elements have different types, or when an element is out of range
 */
export const createElementsBuffer = <T>(data: T[], { size, write }: type_elementWriter<T>, endian: ENDIAN): Buffer => {
    const buffer = Buffer.alloc(data.length * size);
    const elementType = typeof data[0];
    for (let ii = 0; ii < data.length; ii++) {
        // Buffer.writeDoubleLE() and others silently convert null to 0
        if (typeof data[ii] !== elementType) {
            throw new Error(`Element ${ii} of the PVA array is a ${typeof data[ii]}, the first element is a ${elementType}`);
        }
        write(data[ii], buffer, ii * size, endian);
    }
    return buffer;
};
