import type { TCPTransport } from "../TCPTransport/TCPTransport";
import { type_typeIndex, checkType } from "./PvaData_typeEncoding";
import { ENDIAN, readInt16, readInt32, readSize, readString, readUInt8, setField } from "./PvaMethods";


// ---------------------- offset of decoding -----------------------

/**
 * Internal variable for decoding a type buffer. It saves the current location of decoding.
 */
let decodingNewOffset = 0;

/**
 * Obtain the current offset in the data Buffer during this data decoding process.
 * 
 * This offset automatically increases after a Buffer chunk is decoded. It is reset
 * to 0 when the decodeData() is invoked. It cannot be manually modified.
 */
export const getDecodingTypeNewOffset = () => {
    return decodingNewOffset;
}

/**
 * The key-value table that contains 
 * 
 * key: `${ID}`, where the ID is defined in FULL_WITH_ID_TYPE_CODE or FULL_TAGGED_ID_TYPE_CODE.
 * 
 * value: a PVA type. It is an object 
 */
let typesRegistry: Record<string, any> = {};
let isTypeMissing = false;
export const setPvaTypesRegistry = (tcpTransport: TCPTransport) => {
    typesRegistry = tcpTransport.getPvaTypesRegistry();
    isTypeMissing = false;
}

/**
 * If the server has referred to a type that is not in the registry, since setPvaTypesRegistry() was called.
 *
 * The definition was in a message that could not be read, e.g. in the last update of a subscription that was closed already.
 * The server does not send it again on this connection.
 */
export const isPvaTypeMissing = () => isTypeMissing;

// ----------------------- decode size and string --------------------

/**
 * Read a size and move the decodingNewOffset behind it.
 */
const decodeSize = (buffer: Buffer, offset: number, endian: ENDIAN): number => {
    const { size, nextOffset } = readSize(buffer, offset, endian, undefined);
    decodingNewOffset = nextOffset;
    return size;
};

/**
 * Read the name of a type or a field and move the decodingNewOffset behind it.
 */
const decodeString = (buffer: Buffer, offset: number, endian: ENDIAN): string => {
    const { text, nextOffset } = readString(buffer, offset, endian, undefined);
    decodingNewOffset = nextOffset;
    return text;
}

// ---------------------- reduce struct type ------------------------

/**
 * Obtain the number of bits that a field takes in a BitSets: one for the field itself, and in a
 * structure one for each of its fields and sub-fields. The members of a union, and of the elements
 * of a structure or union array, do not have their own bits.
 */
export const countBits = (type: Record<string, any>): number => {
    let count = 1;
    if (type["typeIndex"] === "0x80") {
        for (const fieldType of Object.values<Record<string, any>>(type["fields"])) {
            count = count + countBits(fieldType);
        }
    }
    return count;
}

/**
 * Reduce the type based on a BitSets array. Only the fields appear in the BitSets array
 * are kept. If a structure appears in the BitSets array, all its fields are kept.
 * 
 * @param {Record<string, any>} type The input type, it must be a struct scalar
 * 
 * @param {number[]} bitSets The BitSets array
 * 
 * @returns {any} The reduced type. The input type is not modified. The fields that are completely
 *                kept are the same objects in both types.
 * 
 * @throws when the input type is not a struct scalar
 */
export const reduceStructTypeWithBitSets = (type: Record<string, any>, bitSets: number[]): Record<string, any> => {
    if (type?.["typeIndex"] !== "0x80") {
        throw new Error(`Only a structure type can be reduced, got type ${type?.["typeIndex"]}`);
    }
    const bits = new Set(bitSets);
    // bit 0 is the whole structure
    return bits.has(0) ? type : { ...type, fields: reduceFields(type["fields"], bits, 1) };
}

/**
 * @param {number} firstBit The bit of the first field
 */
const reduceFields = (fields: Record<string, any>, bits: Set<number>, firstBit: number) => {
    const result: Record<string, any> = {};
    let bit = firstBit;
    for (const [fieldName, fieldType] of Object.entries(fields)) {
        if (bits.has(bit)) {
            setField(result, fieldName, fieldType);
        } else if (fieldType["typeIndex"] === "0x80") {
            const subFields = reduceFields(fieldType["fields"], bits, bit + 1);
            if (Object.keys(subFields).length > 0) {
                setField(result, fieldName, { ...fieldType, fields: subFields });
            }
        }
        bit = bit + countBits(fieldType);
    }
    return result;
}


/**
 * Obtain a PVA type from provided Buffer.
 * 
 * @param {Buffer} buffer The Buffer object that contains the type that will be decoded
 *                        It follows the definition in PV Access protocol
 * 
 * @param {number} offset The beginning location in the Buffer for decoding
 * 
 * @param {ENDIAN} endian The endian used for decoding the Buffer
 * 
 * @returns {any} The object that represents a type. It should look like {typeIndex: "0x80", name: "NTScalar", fields: {...}}
 *                or simply {typeIndex: "0x43"}
 *                If the provided Buffer is a NULL_TYPE_CODE (0xff), an empty object is returned.
 *                If the provided Buffer is an ONLY_ID_TYPE_CODE (0xfe), this method will find the corresponding type according
 *                to the provided ID and return it.
 *                If the provide Buffer is an FULL_WITH_ID_TYPE_CODE (0xfd), this method will register this type with the provided
 *                ID. If this ID is already used by another type, then override it.
 * 
 * @throws if the decoding fails.
 *         There are variety of reason that the decoding could fail. For example, the Buffer is incorrectly encoded,
 *         the offset is wrong.
 */
export const decodeType = (
    buffer: Buffer,
    offset: number,
    endian: ENDIAN): any => {

    decodingNewOffset = offset;

    let result: any = { typeIndex: "0x0" };

    const firstByte = readUInt8(buffer, offset, endian);
    if (firstByte === 0xff) {
        decodingNewOffset = offset + 1;
        return {};
    } else if (firstByte === 0xfe) {
        // 0xfe + ID (encoded as signed short)
        decodingNewOffset = decodingNewOffset + 1
        const id = readInt16(buffer, decodingNewOffset, endian);
        decodingNewOffset = decodingNewOffset + 2;

        const idStr = id.toString();
        const result = typesRegistry[idStr];
        if (result === undefined) {
            isTypeMissing = true;
            throw new Error(`Failed to decode the type with ID ${id}: the server has not sent this type`);
        } else {
            // update newOffset: offset + 0xfe (1 byte) + ID length (2 bytes)
            // the purpose of newOffset is only for the next field, it is ok to change it anytime
            decodingNewOffset = offset + 3;
            return result;
        }
    } else if (firstByte === 0xfd) {
        // 0xfd + ID (encoded as signed short) + FieldDesc
        decodingNewOffset = decodingNewOffset + 1
        const id = readInt16(buffer, decodingNewOffset, endian);
        result["id"] = id;
        decodingNewOffset = decodingNewOffset + 2;
    } else if (firstByte === 0xfc) {
        // 0xfc + ID (encoded as signed short) + tag (encoded as a signed int) + FieldDesc
        decodingNewOffset = decodingNewOffset + 1
        const id = readInt16(buffer, decodingNewOffset, endian);
        result["id"] = id;
        decodingNewOffset = decodingNewOffset + 2;
        const tag = readInt32(buffer, decodingNewOffset, endian);
        result["tag"] = tag;
        decodingNewOffset = decodingNewOffset + 4;
    }

    // the typeIndexStr type is guarded by the below if (typeDecoder !== undefined)
    const typeIndexStr = "0x" + readUInt8(buffer, decodingNewOffset, endian).toString(16) as type_typeIndex;
    const typeDecoder = TypeDecoder[typeIndexStr];

    if (typeDecoder === undefined) {
        throw new Error(`Failed to find decoder function for type index ${typeIndexStr} at offset ${decodingNewOffset}. Quit decoding.`);
    }
    // decodingNewOffset is the type index, 0xXX's location
    // ...result must in the front to let typeIndex get overridden
    result = { ...result, ...typeDecoder(buffer, decodingNewOffset, endian) };

    // add to type registry if it is a newly arrived type with ID
    if ((firstByte === 0xfd || firstByte === 0xfc) && result["id"] !== undefined) {
        // register this type
        const idStr = result["id"].toString();
        typesRegistry[idStr] = result;
    }

    checkType(result);

    return result;
}

/**
 * Decode the type of the elements of a structure or union array
 */
const decodeElementType = (buffer: Buffer, offset: number, endian: ENDIAN, elementTypeIndex: "0x80" | "0x81") => {
    // the element type may have its own id or tag. It may also be an object in the type registry, do not modify it
    const { id, tag, typeIndex, ...elementType } = decodeType(buffer, offset, endian);
    if (typeIndex !== elementTypeIndex) {
        throw new Error(`The element type of an array must be ${elementTypeIndex}, got ${typeIndex}`);
    }
    if (id !== undefined) {
        elementType["elementId"] = id;
    }
    if (tag !== undefined) {
        elementType["elementTag"] = tag;
    }
    return elementType;
}

/**
 * Decode the part of a structure or union type after its type index. It is composed of 
 * 
 *  - name of this type (encoded as a variable size string "0x60", may be 0-length)
 *  - number of fields (encodeds as a size)
 *  - 0th field name (encoded as a varaible size string)
 *  - 0th field type (starting from type index "0xXX")
 *  - 1st field name
 *  - 1st field type
 *  - ...
 */
const decodeNameAndFields = (buffer: Buffer, offset: number, endian: ENDIAN) => {
    const name = decodeString(buffer, offset, endian);
    const numFields = decodeSize(buffer, decodingNewOffset, endian);

    const fields: Record<string, any> = {};
    for (let ii = 0; ii < numFields; ii++) {
        const fieldName = decodeString(buffer, decodingNewOffset, endian);
        const fieldType = decodeType(buffer, decodingNewOffset, endian);
        if (Object.keys(fieldType).length === 0) {
            throw new Error(`Field ${fieldName} of type ${name} has no type`);
        }
        if (Object.hasOwn(fields, fieldName)) {
            throw new Error(`Type ${name} has the field ${fieldName} twice`);
        }
        setField(fields, fieldName, fieldType);
    }
    return { name: name, fields: fields };
}

type type_typeDecoder = (buffer: Buffer, offset: number, endian: ENDIAN) => Record<string, any>;

const TypeDecoder: Partial<Record<type_typeIndex, type_typeDecoder>> = {

    // complex_variableSizeArray_variantUnion 
    "0x8a": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x8a",
        };
    },

    // complex_variableSizeArray_union 
    "0x89": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        return {
            ...decodeElementType(buffer, offset + 1, endian, "0x81"),
            typeIndex: "0x89",
        };
    },

    // complex_variableSizeArray_structure 
    "0x88": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        return {
            ...decodeElementType(buffer, offset + 1, endian, "0x80"),
            typeIndex: "0x88",
        };
    },

    // complex_scalar_boundedString 
    "0x83": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x83",
            size: size,
        };
    },

    // complex_scalar_variantUnion 
    "0x82": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x82",
        };
    },

    // complex_scalar_union 
    "0x81": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        return {
            typeIndex: "0x81",
            ...decodeNameAndFields(buffer, offset + 1, endian),
        };
    },

    // complex_scalar_structure 
    "0x80": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        return {
            typeIndex: "0x80",
            ...decodeNameAndFields(buffer, offset + 1, endian),
        };
    },

    // string_fixedSizeArray 
    "0x78": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x78",
            size: size,
        };
    },

    // string_boundedSizeArray 
    "0x70": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x70",
            size: size,
        };
    },

    // string_variableSizeArray 
    "0x68": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x68",
        };
    },

    // string_scalar 
    "0x60": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x60",
        };
    },

    // floatingPoint_fixedSizeArray_binary64 
    "0x5b": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x5b",
            size: size,
        };
    },

    // floatingPoint_fixedSizeArray_binary32 
    "0x5a": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x5a",
            size: size,
        };
    },

    // floatingPoint_boundedSizeArray_binary64 
    "0x53": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x53",
            size: size,
        };
    },

    // floatingPoint_boundedSizeArray_binary32 
    "0x52": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x52",
            size: size,
        };
    },

    // floatingPoint_variableSizeArray_binary64 
    "0x4b": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x4b",
        };
    },

    // floatingPoint_variableSizeArray_binary32 
    "0x4a": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x4a",
        };
    },

    // floatingPoint_scalar_binary64 
    "0x43": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x43",
        };
    },

    // floatingPoint_scalar_binary32 
    "0x42": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x42",
        };
    },

    // integer_fixedSizeArray_unsignedLong 
    "0x3f": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x3f",
            size: size,
        };
    },

    // integer_fixedSizeArray_unsignedInt 
    "0x3e": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x3e",
            size: size,
        };
    },

    // integer_fixedSizeArray_unsignedShort 
    "0x3d": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x3d",
            size: size,
        };
    },

    // integer_fixedSizeArray_unsignedByte 
    "0x3c": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x3c",
            size: size,
        };
    },

    // integer_fixedSizeArray_signedLong 
    "0x3b": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x3b",
            size: size,
        };
    },

    // integer_fixedSizeArray_signedInt 
    "0x3a": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x3a",
            size: size,
        };
    },

    // integer_fixedSizeArray_signedShort 
    "0x39": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x39",
            size: size,
        };
    },

    // integer_fixedSizeArray_signedByte 
    "0x38": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x38",
            size: size,
        };
    },

    // integer_boundedSizeArray_unsignedLong 
    "0x37": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x37",
            size: size,
        };
    },

    // integer_boundedSizeArray_unsignedInt 
    "0x36": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x36",
            size: size,
        };
    },

    // integer_boundedSizeArray_unsignedShort 
    "0x35": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x35",
            size: size,
        };
    },

    // integer_boundedSizeArray_unsignedByte 
    "0x34": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x34",
            size: size,
        };
    },

    // integer_boundedSizeArray_signedLong 
    "0x33": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x33",
            size: size
        };
    },

    // integer_boundedSizeArray_signedInt 
    "0x32": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x32",
            size: size
        };
    },

    // integer_boundedSizeArray_signedShort 
    "0x31": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x31",
            size: size,
        };
    },

    // integer_boundedSizeArray_signedByte 
    "0x30": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x30",
            size: size,
        };
    },

    // integer_variableSizeArray_unsignedLong 
    "0x2f": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x2f",
        };
    },

    // integer_variableSizeArray_unsignedInt 
    "0x2e": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x2e",
        };
    },

    // integer_variableSizeArray_unsignedShort 
    "0x2d": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x2d",
        };
    },

    // integer_variableSizeArray_unsignedByte 
    "0x2c": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x2c",
        };
    },

    // integer_variableSizeArray_signedLong 
    "0x2b": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x2b",
        };
    },

    // integer_variableSizeArray_signedInt 
    "0x2a": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x2a",
        };
    },

    // integer_variableSizeArray_signedShort 
    "0x29": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x29",
        };
    },

    // integer_variableSizeArray_signedByte 
    "0x28": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x28",
        };
    },

    // integer_scalar_unsignedLong 
    "0x27": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x27",
        };
    },

    // integer_scalar_unsignedInt 
    "0x26": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x26",
        };
    },

    // integer_scalar_unsignedShort 
    "0x25": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x25",
        };
    },

    // integer_scalar_unsignedByte 
    "0x24": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x24",
        };
    },

    // integer_scalar_signedLong 
    "0x23": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x23",
        };
    },

    // integer_scalar_signedInt 
    "0x22": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x22",
        };
    },

    // integer_scalar_signedShort 
    "0x21": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x21",
        };
    },

    // integer_scalar_signedByte 
    "0x20": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x20",
        };
    },

    // boolean_fixedSizeArray 
    "0x18": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x18",
            size: size,
        };
    },

    // boolean_boundedSizeArray 
    "0x10": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        let newOffset = offset + 1;
        const size = decodeSize(buffer, newOffset, endian);
        return {
            typeIndex: "0x10",
            size: size,
        };
    },

    // boolean_variableSizeArray 
    "0x8": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x8",
        };
    },

    // boolean_scalar 
    "0x0": (buffer: Buffer, offset: number, endian: ENDIAN) => {
        decodingNewOffset = offset + 1;
        return {
            typeIndex: "0x0",
        };
    },
}


