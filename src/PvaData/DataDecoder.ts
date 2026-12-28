import { checkDataAndType, checkType, obtainElementType, SIZE_TYPE, type_typeIndex, typeIndexEnum, UNSELECTED_UNION_INDEX } from "./PvaData_typeEncoding";
import { checkRemainingBytes, elementFormats, ENDIAN, NULL_SIZE, readElements, readSize, readString, readUInt8, setField, type_elementReader } from "./PvaMethods";
import { decodeType, getDecodingTypeNewOffset } from "./TypeDecoder";

// ---------------------- offset of decoding -----------------------

/**
 * Internal variable for decoding a data buffer. It saves the current location of decoding.
 */
let decodingNewOffset = 0;

/**
 * Obtain the current offset in the data Buffer during this data decoding process.
 * 
 * This offset automatically increases after a Buffer chunk is decoded. It is reset
 * to 0 when the decodeData() is invoked. It cannot be manually modified.
 */
export const getDecodingDataNewOffset = () => {
    return decodingNewOffset;
}

// ------------------------- size data decoding ---------------------

/**
 * Read a size and move the decodingNewOffset behind it.
 */
const decodeSize = (buffer: Buffer, offset: number, endian: ENDIAN, sizeType: SIZE_TYPE | undefined): number => {
    const { size, nextOffset } = readSize(buffer, offset, endian, sizeType);
    decodingNewOffset = nextOffset;
    return size;
};

// ---------------------- Status data decoding ----------------------

const type_statusSimplified = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "Status",
    fields: {
        type: { typeIndex: typeIndexEnum.integer_scalar_unsignedByte },
    }
}

const type_statusFull = {
    typeIndex: typeIndexEnum.complex_scalar_structure,
    name: "Status",
    fields: {
        type: { typeIndex: typeIndexEnum.integer_scalar_unsignedByte },
        message: { typeIndex: typeIndexEnum.string_scalar },
        callTree: { typeIndex: typeIndexEnum.string_scalar },
    }
}

/**
 * Decode the Status buffer.
 * 
 * There are 2 variant types for this data type: {type: ...} and {type: ..., message: ..., callTree: ...}
 * 
 * The first type must be {type: 0xff}, 
 * 
 * The second type may look like {type: 0x00 | 0x01 | 0x02 | 0x03, ...}, where 
 * 0x00 means OK, 0x01 means WARNING, 0x02 means ERROR, and 0x03 means FATAL
 * 
 * @throws when the decoding fails or the decoded result is not in above format
 */
export const decodeStatus = (buffer: Buffer, offset: number, endian: ENDIAN) => {
    const dataSimplified = decodeData(type_statusSimplified, buffer, offset, endian);
    if (dataSimplified["type"] === 0xff) {
        return dataSimplified;
    } else {
        const dataFull = decodeData(type_statusFull, buffer, offset, endian);
        if (dataFull["type"] !== 0x00 && dataFull["type"] !== 0x01 && dataFull["type"] !== 0x02 && dataFull["type"] !== 0x03) {
            throw new Error("Error decoding Status buffer: type must be 0x00, 0x01, 0x02 or 0x03");
        }
        return dataFull;
    }
}

// ------------------------ BitSets data decoding -------------------

/**
 * Obtain the numbers of the bits that are set.
 * 
 * The mask is a size in bytes, then 64-bit words in the byte order of the message, then the
 * remaining bytes one by one. In a little endian message this is the same as a sequence of bytes.
 * 
 * @throws when the buffer cannot be successfully decoded
 */
export const decodeBitSets = (buffer: Buffer, offset: number, endian: ENDIAN) => {
    const size = decodeSize(buffer, offset, endian, SIZE_TYPE.size);
    checkRemainingBytes(buffer, decodingNewOffset, size);
    const mask = Buffer.from(buffer.subarray(decodingNewOffset, decodingNewOffset + size));
    decodingNewOffset = decodingNewOffset + size;
    if (endian === ENDIAN.BIG) {
        mask.subarray(0, size - size % 8).swap64();
    }

    const result: number[] = [];
    for (let ii = 0; ii < size; ii++) {
        for (let jj = 0; jj < 8; jj++) {
            if ((mask[ii] >> jj) & 0x01) {
                result.push(ii * 8 + jj);
            }
        }
    }
    return result;
}

// ------------------------ PVA data decoding -----------------------

/**
 * Decode PVA a Buffer data using the provided type.
 * 
 * @param {any} type The type of the data, it is an object in form of {typeIndex: "0x81", fields: {...}}
 * 
 * @param {Buffer} buffer The Buffer object that contains the data that will be decoded
 *                        It must match the provided type
 * 
 * @param {number} offset The beginning location in the Buffer for decoding
 * 
 * @param {ENDIAN} endian The endian used for decoding the Buffer
 * 
 * @returns {any} The object or data that contains the data, e.g. 37, ["ab", "cd"], {value: 22, timeStamp: {...}}
 * 
 * @throws if the decoding fails.
 *         There are variety of reason that the decoding could fail. For example, the type and Buffer are not matched,
 *         cannot find the decoder function for this type, format error in Buffer or type.
 */
export const decodeData = (
    type: any,
    buffer: Buffer,
    offset: number,
    endian: ENDIAN) => {
    // both checks go through the whole type tree
    checkType(type);
    const result = decodeCheckedType(type, buffer, offset, endian);
    checkDataAndType(result, type);
    return result;
}

/**
 * Same as decodeData(), for the parts of a type that has been checked already.
 */
const decodeCheckedType = (
    type: any,
    buffer: Buffer,
    offset: number,
    endian: ENDIAN): any => {
    const typeIndex = type["typeIndex"] as type_typeIndex;
    const decoder = DataDecoder[typeIndex];
    if (decoder === undefined) {
        throw new Error(`Cannot find data decoder for type index ${typeIndex}`);
    }
    return decoder(type, buffer, offset, endian);
}

/**
 * Read the byte in front of each element of a structure, union or variant union array.
 * 0x00 means this element is null, anything else means this element is not null.
 */
const decodePresenceFlag = (buffer: Buffer, endian: ENDIAN): boolean => {
    const flag = readUInt8(buffer, decodingNewOffset, endian);
    decodingNewOffset = decodingNewOffset + 1;
    return flag !== 0;
}

const decodeElement = <T>(buffer: Buffer, offset: number, endian: ENDIAN, format: type_elementReader<T>): T => {
    const result = format.read(buffer, offset, endian);
    decodingNewOffset = offset + format.size;
    return result;
}

/**
 * Elements of a fixed size array, their number is in the type
 */
const decodeFixedSizeArray = <T>(type: { size: number }, buffer: Buffer, offset: number, endian: ENDIAN, format: type_elementReader<T>): T[] => {
    const result = readElements(buffer, offset, type["size"], format, endian);
    decodingNewOffset = offset + type["size"] * format.size;
    return result;
}

/**
 * Elements of a bounded or variable size array, their number is in front of the first element
 */
const decodeSizedArray = <T>(type: { sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN, format: type_elementReader<T>): T[] => {
    const size = decodeSize(buffer, offset, endian, type["sizeType"]);
    const result = readElements(buffer, decodingNewOffset, size, format, endian);
    decodingNewOffset = decodingNewOffset + size * format.size;
    return result;
}

const decodeString = (buffer: Buffer, offset: number, endian: ENDIAN, sizeType: SIZE_TYPE | undefined): string => {
    const { text, nextOffset } = readString(buffer, offset, endian, sizeType);
    decodingNewOffset = nextOffset;
    return text;
}

const decodeStrings = (count: number, buffer: Buffer, offset: number, endian: ENDIAN): string[] => {
    decodingNewOffset = offset;
    const result: string[] = [];
    for (let ii = 0; ii < count; ii++) {
        result.push(decodeString(buffer, decodingNewOffset, endian, undefined));
    }
    return result;
}

/**
 * Decode a value that is sent together with its type
 *
 * @returns {} when it is null, then there is neither a type nor a value
 */
const decodeVariantUnion = (buffer: Buffer, offset: number, endian: ENDIAN): { type?: any, value?: any } => {
    const type = decodeType(buffer, offset, endian);
    // get the offset from TypeDecoder
    decodingNewOffset = getDecodingTypeNewOffset();
    if (Object.keys(type).length === 0) {
        return {};
    }
    return { type: type, value: decodeCheckedType(type, buffer, decodingNewOffset, endian) };
}

type type_dataDecoder = (type: any, buffer: Buffer, offset: number, endian: ENDIAN) => any;

const DataDecoder: Partial<Record<type_typeIndex, type_dataDecoder>> = {

    // complex_variableSizeArray_variantUnion
    "0x8a": (type: { typeIndex: "0x8a", id?: number, tag?: number, sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN) => {
        const size = decodeSize(buffer, offset, endian, type["sizeType"]);
        const result: any[] = [];
        for (let ii = 0; ii < size; ii++) {
            // {} is a null element, an element without a type is the same
            result.push(decodePresenceFlag(buffer, endian) ? decodeVariantUnion(buffer, decodingNewOffset, endian) : {});
        }
        return result;
    },

    // complex_variableSizeArray_union
    "0x89": (type: { typeIndex: "0x89", name: string, id?: number, tag?: number, elementId?: number, elementTag?: number, sizeType?: SIZE_TYPE, elementSizeType?: SIZE_TYPE, fields: Record<string, any> }, buffer: Buffer, offset: number, endian: ENDIAN) => {
        const size = decodeSize(buffer, offset, endian, type["sizeType"]);
        const elementType = obtainElementType(type, "0x81");
        const result: any[] = [];
        for (let ii = 0; ii < size; ii++) {
            const union = decodePresenceFlag(buffer, endian) ? decodeCheckedType(elementType, buffer, decodingNewOffset, endian) : undefined;
            // {} is a null element, an element without a selected member is the same
            result.push(union === undefined || union["index"] === UNSELECTED_UNION_INDEX ? {} : union);
        }
        return result;
    },

    // complex_variableSizeArray_structure
    "0x88": (type: { typeIndex: "0x88", name: string, id?: number, tag?: number, elementId?: number, elementTag?: number, sizeType?: SIZE_TYPE, elementSizeType?: SIZE_TYPE, fields: Record<string, any> }, buffer: Buffer, offset: number, endian: ENDIAN) => {
        const size = decodeSize(buffer, offset, endian, type["sizeType"]);
        const elementType = obtainElementType(type, "0x80");
        const result: any[] = [];
        for (let ii = 0; ii < size; ii++) {
            // {} is a null element
            result.push(decodePresenceFlag(buffer, endian) ? decodeCheckedType(elementType, buffer, decodingNewOffset, endian) : {});
        }
        return result;
    },

    // complex_scalar_boundedString
    "0x83": (type: { typeIndex: "0x83", size: number, id?: number, tag?: number, sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN) =>
        decodeString(buffer, offset, endian, type["sizeType"]),

    // complex_scalar_variantUnion
    "0x82": (type: { typeIndex: "0x82", id?: number, tag?: number, sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN) =>
        decodeVariantUnion(buffer, offset, endian),

    // complex_scalar_union
    "0x81": (type: { typeIndex: "0x81", name: string, id?: number, tag?: number, sizeType?: SIZE_TYPE, fields: Record<string, any> }, buffer: Buffer, offset: number, endian: ENDIAN) => {
        // no member is selected, for example an image PV before its first frame
        if (type["sizeType"] !== SIZE_TYPE.unsigned_short && buffer[offset] === NULL_SIZE) {
            decodingNewOffset = offset + 1;
            return { index: UNSELECTED_UNION_INDEX, value: undefined };
        }

        const index = decodeSize(buffer, offset, endian, type["sizeType"]);
        const fieldTypes = Object.values(type["fields"]);
        if (index >= fieldTypes.length) {
            throw new Error(`Union ${type["name"]} has ${fieldTypes.length} members, member ${index} does not exist`);
        }

        // return must include the index, we don't want to lose any information
        return { index: index, value: decodeCheckedType(fieldTypes[index], buffer, decodingNewOffset, endian) };
    },

    // complex_scalar_structure
    "0x80": (type: { typeIndex: "0x80", name: string, id?: number, tag?: number, sizeType?: SIZE_TYPE, fields: Record<string, any> }, buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset;
        const result: Record<string, any> = {};
        for (const [fieldName, fieldType] of Object.entries(type["fields"])) {
            setField(result, fieldName, decodeCheckedType(fieldType, buffer, decodingNewOffset, endian));
        }
        return result;
    },

    // string_fixedSizeArray
    "0x78": (type: { typeIndex: "0x78", size: number, id?: number, tag?: number, sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN) =>
        decodeStrings(type["size"], buffer, offset, endian),

    // string_boundedSizeArray
    "0x70": (type: { typeIndex: "0x70", size: number, id?: number, tag?: number, sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN) => {
        const size = decodeSize(buffer, offset, endian, type["sizeType"]);
        return decodeStrings(size, buffer, decodingNewOffset, endian);
    },

    // string_variableSizeArray
    "0x68": (type: { typeIndex: "0x68", id?: number, tag?: number, sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN) => {
        const size = decodeSize(buffer, offset, endian, type["sizeType"]);
        return decodeStrings(size, buffer, decodingNewOffset, endian);
    },

    // string_scalar
    "0x60": (type: { typeIndex: "0x60", id?: number, tag?: number, sizeType?: SIZE_TYPE }, buffer: Buffer, offset: number, endian: ENDIAN) =>
        decodeString(buffer, offset, endian, type["sizeType"]),

    // floatingPoint_fixedSizeArray_binary64
    "0x5b": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.double),

    // floatingPoint_fixedSizeArray_binary32
    "0x5a": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.float),

    // floatingPoint_boundedSizeArray_binary64
    "0x53": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.double),

    // floatingPoint_boundedSizeArray_binary32
    "0x52": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.float),

    // floatingPoint_variableSizeArray_binary64
    "0x4b": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.double),

    // floatingPoint_variableSizeArray_binary32
    "0x4a": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.float),

    // floatingPoint_scalar_binary64
    "0x43": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.double),

    // floatingPoint_scalar_binary32
    "0x42": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.float),

    // integer_fixedSizeArray_unsignedLong
    "0x3f": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.uint64),

    // integer_fixedSizeArray_unsignedInt
    "0x3e": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.uint32),

    // integer_fixedSizeArray_unsignedShort
    "0x3d": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.uint16),

    // integer_fixedSizeArray_unsignedByte
    "0x3c": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.uint8),

    // integer_fixedSizeArray_signedLong
    "0x3b": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.int64),

    // integer_fixedSizeArray_signedInt
    "0x3a": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.int32),

    // integer_fixedSizeArray_signedShort
    "0x39": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.int16),

    // integer_fixedSizeArray_signedByte
    "0x38": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.int8),

    // integer_boundedSizeArray_unsignedLong
    "0x37": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint64),

    // integer_boundedSizeArray_unsignedInt
    "0x36": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint32),

    // integer_boundedSizeArray_unsignedShort
    "0x35": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint16),

    // integer_boundedSizeArray_unsignedByte
    "0x34": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint8),

    // integer_boundedSizeArray_signedLong
    "0x33": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int64),

    // integer_boundedSizeArray_signedInt
    "0x32": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int32),

    // integer_boundedSizeArray_signedShort
    "0x31": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int16),

    // integer_boundedSizeArray_signedByte
    "0x30": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int8),

    // integer_variableSizeArray_unsignedLong
    "0x2f": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint64),

    // integer_variableSizeArray_unsignedInt
    "0x2e": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint32),

    // integer_variableSizeArray_unsignedShort
    "0x2d": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint16),

    // integer_variableSizeArray_unsignedByte
    "0x2c": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.uint8),

    // integer_variableSizeArray_signedLong
    "0x2b": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int64),

    // integer_variableSizeArray_signedInt
    "0x2a": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int32),

    // integer_variableSizeArray_signedShort
    "0x29": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int16),

    // integer_variableSizeArray_signedByte
    "0x28": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.int8),

    // integer_scalar_unsignedLong
    "0x27": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.uint64),

    // integer_scalar_unsignedInt
    "0x26": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.uint32),

    // integer_scalar_unsignedShort
    "0x25": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.uint16),

    // integer_scalar_unsignedByte
    "0x24": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.uint8),

    // integer_scalar_signedLong
    "0x23": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.int64),

    // integer_scalar_signedInt
    "0x22": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.int32),

    // integer_scalar_signedShort
    "0x21": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.int16),

    // integer_scalar_signedByte
    "0x20": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.int8),

    // boolean_fixedSizeArray
    "0x18": (type, buffer, offset, endian) => decodeFixedSizeArray(type, buffer, offset, endian, elementFormats.boolean),

    // boolean_boundedSizeArray
    "0x10": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.boolean),

    // boolean_variableSizeArray
    "0x8": (type, buffer, offset, endian) => decodeSizedArray(type, buffer, offset, endian, elementFormats.boolean),

    // boolean_scalar
    "0x0": (type, buffer, offset, endian) => decodeElement(buffer, offset, endian, elementFormats.boolean),
}
