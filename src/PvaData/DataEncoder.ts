import { type_typeIndex, checkDataAndType, isNullElement, obtainElementType, SIZE_TYPE, UNSELECTED_UNION_INDEX } from "./PvaData_typeEncoding";
import { createElementsBuffer, createSizeBuffer, elementFormats, ENDIAN, NULL_SIZE, type_elementWriter } from "./PvaMethods";
import { encodeType } from "./TypeEncoder";


/**
 * Encode a number array to BitSets Buffer. 
 * 
 * A BitSets buffer is composed of a "size" and a series of bytes 
 * whose "1" bit value's position is the input number array's element value.
 * Each full group of 8 bytes is a 64-bit word in the byte order of the message, see decodeBitSets().
 * 
 * @param {number[]} bitSets The number array to be encoded
 * 
 * @param {ENDIAN} endian The endian used in the encoding
 * 
 * @returns {Buffer} a buffer that represnets this BitSets
 */
export function encodeBitSets(bitSets: number[], endian: ENDIAN) {
    const size = bitSets.length === 0 ? 0 : Math.floor(Math.max(...bitSets) / 8) + 1;
    const mask = Buffer.alloc(size);
    for (const bit of bitSets) {
        mask[Math.floor(bit / 8)] |= 1 << (bit % 8);
    }
    if (endian === ENDIAN.BIG) {
        mask.subarray(0, size - size % 8).swap64();
    }
    return Buffer.concat([createSizeBuffer(size, endian, undefined), mask]);
}

/**
 * Encode a PVA data to a Buffer object using the provided type.
 * 
 * @param {any} type The type of the data, it is an object in form of {typeIndex: "0x81", name: "NTScalar", fields: {...}} 
 *                   or simply {typeIndex: "0x43"}
 * 
 * @param {any} data The data in form of number | string | number[] | string[] | bigint | bigint[], like 33, 98n, "abc", [9, 7]
 *                   or an object, like {value: 77, timeStamp: {secondsSinceEposh: 123, nanoSeconds: 55}}. 
 *                   It must match with the type.
 * 
 * @param {ENDIAN} endian The endian used for encoding the data.
 * 
 * @returns {Buffer} The Buffer object that contains the data.
 * 
 * @throws if the encoding fails.
 *         There are variety of reason that the encoding could fail. For example, the type and data are not matched,
 *         cannot find the encoder function for this type, format error in data or type.
 */
export const encodeData = (
    type: any,
    data: any,
    endian: ENDIAN) => {

    // type guard, it goes through the whole type tree
    checkDataAndType(data, type);
    return encodeCheckedData(type, data, endian);
}

/**
 * Same as encodeData(), for the parts of data that has been checked already.
 */
const encodeCheckedData = (
    type: any,
    data: any,
    endian: ENDIAN): Buffer => {
    const typeIndex = type["typeIndex"] as type_typeIndex;
    const encoder = DataEncoder[typeIndex];
    if (encoder === undefined) {
        throw new Error(`Cannot find data encoder for type index ${typeIndex}`);
    }
    return encoder(data, type, endian);
}

const encodeElement = <T>(data: T, format: type_elementWriter<T>, endian: ENDIAN): Buffer => {
    const buffer = Buffer.alloc(format.size);
    format.write(data, buffer, 0, endian);
    return buffer;
}

/**
 * Elements of a bounded or variable size array, their number is in front of the first element
 */
const encodeSizedArray = <T>(data: T[], type: { sizeType?: SIZE_TYPE }, format: type_elementWriter<T>, endian: ENDIAN): Buffer =>
    Buffer.concat([createSizeBuffer(data.length, endian, type["sizeType"]), createElementsBuffer(data, format, endian)]);

/**
 * The size of a string is its number of UTF-8 bytes, not its number of characters.
 *
 * @throws when an element of an array is not a string, Buffer.from() would take the numbers of an array for characters
 */
const encodeString = (data: string, endian: ENDIAN, sizeType: SIZE_TYPE | undefined): Buffer => {
    if (typeof data !== "string") {
        throw new Error(`A PVA string cannot be made of data with the type ${typeof data}`);
    }
    const stringBuffer = Buffer.from(data, "utf-8");
    return Buffer.concat([createSizeBuffer(stringBuffer.length, endian, sizeType), stringBuffer]);
}

const encodeStrings = (data: string[], endian: ENDIAN): Buffer =>
    Buffer.concat(data.map(str => encodeString(str, endian, undefined)));

/**
 * Elements of a structure or union array. There is a 0x00 or 0x01 in front of each element:
 * 0x00 means this element is null, 0x01 means this element is not null.
 */
const encodeNullableElements = (data: any[], elementType: any, endian: ENDIAN): Buffer =>
    Buffer.concat(data.flatMap(element => isNullElement(element) ? [Buffer.from([0x00])] : [Buffer.from([0x01]), encodeCheckedData(elementType, element, endian)]));

type type_dataEncoder = (data: any, type: any, endian: ENDIAN) => Buffer;

const DataEncoder: Partial<Record<type_typeIndex, type_dataEncoder>> = {

    // complex_variableSizeArray_variantUnion
    "0x8a": (data: any[], type: { typeIndex: "0x8a", id?: number, tag?: number, sizeType?: SIZE_TYPE }, endian: ENDIAN) => {
        if (data.length > 0) {
            throw new Error("Writing an array of variant unions (any[]) is not supported");
        }
        return createSizeBuffer(0, endian, type["sizeType"]);
    },

    // complex_variableSizeArray_union
    "0x89": (data: any[], type: { typeIndex: "0x89", name: string, id?: number, tag?: number, elementId?: number, elementTag?: number, sizeType?: SIZE_TYPE, elementSizeType?: SIZE_TYPE, fields: Record<string, any> }, endian: ENDIAN) =>
        Buffer.concat([createSizeBuffer(data.length, endian, type["sizeType"]), encodeNullableElements(data, obtainElementType(type, "0x81"), endian)]),

    // complex_variableSizeArray_structure
    "0x88": (data: any[], type: { typeIndex: "0x88", name: string, id?: number, tag?: number, elementId?: number, elementTag?: number, sizeType?: SIZE_TYPE, elementSizeType?: SIZE_TYPE, fields: Record<string, any> }, endian: ENDIAN) =>
        Buffer.concat([createSizeBuffer(data.length, endian, type["sizeType"]), encodeNullableElements(data, obtainElementType(type, "0x80"), endian)]),

    // complex_scalar_boundedString
    "0x83": (data: string, type: { typeIndex: "0x83", size: number, id?: number, tag?: number, sizeType?: SIZE_TYPE }, endian: ENDIAN) => {
        const length = Buffer.byteLength(data, "utf-8");
        if (length > type["size"]) {
            throw new Error(`A string of ${length} bytes does not fit in a bounded string of ${type["size"]} bytes`);
        }
        return encodeString(data, endian, type["sizeType"]);
    },

    // complex_scalar_variantUnion
    "0x82": (data: any, type: { typeIndex: "0x82", id?: number, tag?: number, sizeType?: SIZE_TYPE }, endian: ENDIAN) =>
        isNullElement(data) ? Buffer.from([NULL_SIZE]) :
            Buffer.concat([encodeType(data["type"], endian), encodeCheckedData(data["type"], data["value"], endian)]),

    // complex_scalar_union
    "0x81": (data: any, type: { typeIndex: "0x81", name: string, id?: number, tag?: number, sizeType?: SIZE_TYPE, fields: Record<string, any> }, endian: ENDIAN) => {
        if (data["index"] === UNSELECTED_UNION_INDEX) {
            return Buffer.from([NULL_SIZE]);
        }
        const selectedType = Object.values(type["fields"])[data["index"]];
        return Buffer.concat([createSizeBuffer(data["index"], endian, type["sizeType"]), encodeCheckedData(selectedType, data["value"], endian)]);
    },

    // complex_scalar_structure
    "0x80": (data: any, type: { typeIndex: "0x80", name: string, id?: number, tag?: number, sizeType?: SIZE_TYPE, fields: Record<string, any> }, endian: ENDIAN) =>
        // the order of the fields is the one of the type
        Buffer.concat(Object.entries(type["fields"]).map(([fieldName, fieldType]) => encodeCheckedData(fieldType, data[fieldName], endian))),

    // string_fixedSizeArray
    "0x78": (data: string[], type: { typeIndex: "0x78", size: number, id?: number, tag?: number, sizeType?: SIZE_TYPE }, endian: ENDIAN) =>
        encodeStrings(data, endian),

    // string_boundedSizeArray
    "0x70": (data: string[], type: { typeIndex: "0x70", size: number, id?: number, tag?: number, sizeType?: SIZE_TYPE }, endian: ENDIAN) =>
        Buffer.concat([createSizeBuffer(data.length, endian, type["sizeType"]), encodeStrings(data, endian)]),

    // string_variableSizeArray
    "0x68": (data: string[], type: { typeIndex: "0x68", id?: number, tag?: number, sizeType?: SIZE_TYPE }, endian: ENDIAN) =>
        Buffer.concat([createSizeBuffer(data.length, endian, type["sizeType"]), encodeStrings(data, endian)]),

    // string_scalar
    "0x60": (data: string, type: { typeIndex: "0x60", id?: number, tag?: number, sizeType?: SIZE_TYPE }, endian: ENDIAN) =>
        encodeString(data, endian, type["sizeType"]),

    // floatingPoint_fixedSizeArray_binary64
    "0x5b": (data, type, endian) => createElementsBuffer(data, elementFormats.double, endian),

    // floatingPoint_fixedSizeArray_binary32
    "0x5a": (data, type, endian) => createElementsBuffer(data, elementFormats.float, endian),

    // floatingPoint_boundedSizeArray_binary64
    "0x53": (data, type, endian) => encodeSizedArray(data, type, elementFormats.double, endian),

    // floatingPoint_boundedSizeArray_binary32
    "0x52": (data, type, endian) => encodeSizedArray(data, type, elementFormats.float, endian),

    // floatingPoint_variableSizeArray_binary64
    "0x4b": (data, type, endian) => encodeSizedArray(data, type, elementFormats.double, endian),

    // floatingPoint_variableSizeArray_binary32
    "0x4a": (data, type, endian) => encodeSizedArray(data, type, elementFormats.float, endian),

    // floatingPoint_scalar_binary64
    "0x43": (data, type, endian) => encodeElement(data, elementFormats.double, endian),

    // floatingPoint_scalar_binary32
    "0x42": (data, type, endian) => encodeElement(data, elementFormats.float, endian),

    // integer_fixedSizeArray_unsignedLong
    "0x3f": (data, type, endian) => createElementsBuffer(data, elementFormats.uint64, endian),

    // integer_fixedSizeArray_unsignedInt
    "0x3e": (data, type, endian) => createElementsBuffer(data, elementFormats.uint32, endian),

    // integer_fixedSizeArray_unsignedShort
    "0x3d": (data, type, endian) => createElementsBuffer(data, elementFormats.uint16, endian),

    // integer_fixedSizeArray_unsignedByte
    "0x3c": (data, type, endian) => createElementsBuffer(data, elementFormats.uint8, endian),

    // integer_fixedSizeArray_signedLong
    "0x3b": (data, type, endian) => createElementsBuffer(data, elementFormats.int64, endian),

    // integer_fixedSizeArray_signedInt
    "0x3a": (data, type, endian) => createElementsBuffer(data, elementFormats.int32, endian),

    // integer_fixedSizeArray_signedShort
    "0x39": (data, type, endian) => createElementsBuffer(data, elementFormats.int16, endian),

    // integer_fixedSizeArray_signedByte
    "0x38": (data, type, endian) => createElementsBuffer(data, elementFormats.int8, endian),

    // integer_boundedSizeArray_unsignedLong
    "0x37": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint64, endian),

    // integer_boundedSizeArray_unsignedInt
    "0x36": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint32, endian),

    // integer_boundedSizeArray_unsignedShort
    "0x35": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint16, endian),

    // integer_boundedSizeArray_unsignedByte
    "0x34": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint8, endian),

    // integer_boundedSizeArray_signedLong
    "0x33": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int64, endian),

    // integer_boundedSizeArray_signedInt
    "0x32": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int32, endian),

    // integer_boundedSizeArray_signedShort
    "0x31": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int16, endian),

    // integer_boundedSizeArray_signedByte
    "0x30": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int8, endian),

    // integer_variableSizeArray_unsignedLong
    "0x2f": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint64, endian),

    // integer_variableSizeArray_unsignedInt
    "0x2e": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint32, endian),

    // integer_variableSizeArray_unsignedShort
    "0x2d": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint16, endian),

    // integer_variableSizeArray_unsignedByte
    "0x2c": (data, type, endian) => encodeSizedArray(data, type, elementFormats.uint8, endian),

    // integer_variableSizeArray_signedLong
    "0x2b": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int64, endian),

    // integer_variableSizeArray_signedInt
    "0x2a": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int32, endian),

    // integer_variableSizeArray_signedShort
    "0x29": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int16, endian),

    // integer_variableSizeArray_signedByte
    "0x28": (data, type, endian) => encodeSizedArray(data, type, elementFormats.int8, endian),

    // integer_scalar_unsignedLong
    "0x27": (data, type, endian) => encodeElement(data, elementFormats.uint64, endian),

    // integer_scalar_unsignedInt
    "0x26": (data, type, endian) => encodeElement(data, elementFormats.uint32, endian),

    // integer_scalar_unsignedShort
    "0x25": (data, type, endian) => encodeElement(data, elementFormats.uint16, endian),

    // integer_scalar_unsignedByte
    "0x24": (data, type, endian) => encodeElement(data, elementFormats.uint8, endian),

    // integer_scalar_signedLong
    "0x23": (data, type, endian) => encodeElement(data, elementFormats.int64, endian),

    // integer_scalar_signedInt
    "0x22": (data, type, endian) => encodeElement(data, elementFormats.int32, endian),

    // integer_scalar_signedShort
    "0x21": (data, type, endian) => encodeElement(data, elementFormats.int16, endian),

    // integer_scalar_signedByte
    "0x20": (data, type, endian) => encodeElement(data, elementFormats.int8, endian),

    // boolean_fixedSizeArray
    "0x18": (data, type, endian) => createElementsBuffer(data, elementFormats.boolean, endian),

    // boolean_boundedSizeArray
    "0x10": (data, type, endian) => encodeSizedArray(data, type, elementFormats.boolean, endian),

    // boolean_variableSizeArray
    "0x8": (data, type, endian) => encodeSizedArray(data, type, elementFormats.boolean, endian),

    // boolean_scalar
    "0x0": (data, type, endian) => encodeElement(data, elementFormats.boolean, endian),
}
