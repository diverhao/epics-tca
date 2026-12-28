
export enum SIZE_TYPE {
    size,
    unsigned_short,
}


// ------------------------- error messages -------------------------

const describeType = (type: any) => `type ${type?.["typeIndex"]}${type?.["name"] ? ` (${type["name"]})` : ""}`;

const describeData = (data: any) => {
    if (Array.isArray(data)) {
        return `an array of ${data.length} elements`;
    }
    return typeof data === "object" && data !== null ? `an object with the fields [${Object.keys(data)}]` : typeof data;
}

const dataMismatch = (data: any, type: any) => {
    const limit = type?.["size"] === undefined ? "" : ` with size ${type["size"]}`;
    const fields = type?.["fields"] ? ` with the fields [${Object.keys(type["fields"])}]` : "";
    return new Error(`PVA data does not match ${describeType(type)}${limit}${fields}: got ${describeData(data)}`);
}

const invalidType = (type: any) => new Error(`Invalid PVA type description: ${describeType(type)}`);

// ------------------------- element types --------------------------

/**
 * The type of one element of a structure array or a union array.
 */
export const obtainElementType = (arrayType: Record<string, any>, elementTypeIndex: "0x80" | "0x81") => ({
    typeIndex: elementTypeIndex,
    name: arrayType["name"],
    fields: arrayType["fields"],
    id: arrayType["elementId"],
    tag: arrayType["elementTag"],
    sizeType: arrayType["elementSizeType"],
});

/**
 * The "index" of a union without a selected member. Its "value" is undefined.
 */
export const UNSELECTED_UNION_INDEX = -1;

/**
 * In our data an empty object {} stands for a null element of a structure, union or variant union array, and for a variant
 * union without a value.
 */
export const isNullElement = (element: any) => typeof element === "object" && element !== null && Object.keys(element).length === 0;

// -------------------------- type guards ---------------------------
/**
 * Check if a data belongs to a type.
 * 
 * @returns {void} if the data and type match.
 * 
 * @throws when the type and data do not match.
 */
export const checkDataAndType = (data: any, type: any) => {
    // guards that "type" is an object
    const typeIndex = type?.["typeIndex"];
    const typeOfData = typeof data;

    // mandatory "typeIndex" field
    if (typeof typeIndex !== "string") {
        throw dataMismatch(data, type);
    }

    // optional "id" field
    if (
        typeof type["id"] !== "number" &&
        type["id"] !== undefined) {
        throw dataMismatch(data, type);
    }

    // optional "tag" field
    if (
        typeof type["tag"] !== "number" &&
        type["tag"] !== undefined) {
        throw dataMismatch(data, type);
    }

    // optional "sizeType" field
    if (
        type["sizeType"] !== SIZE_TYPE.size &&
        type["sizeType"] !== SIZE_TYPE.unsigned_short &&
        type["sizeType"] !== undefined) {
        throw dataMismatch(data, type);
    }

    // complex_variableSizeArray_variantUnion
    if (typeIndex === "0x8a") {
        if (Array.isArray(data)) {
            for (const element of data) {
                checkDataAndType(element, { typeIndex: "0x82" });
            }
            return;
        }
        throw dataMismatch(data, type);
    }

    // complex_variableSizeArray_union
    if (typeIndex === "0x89") {
        if (
            Array.isArray(data) &&
            (
                typeof type["elementId"] === "number" ||
                typeof type["elementId"] === "undefined"
            ) &&
            (
                typeof type["elementTag"] === "number" ||
                typeof type["elementTag"] === "undefined"
            )
        ) {
            const elementType = obtainElementType(type, "0x81");
            for (const element of data) {
                // null data is allowed
                if (!isNullElement(element)) {
                    checkDataAndType(element, elementType);
                }
            }
            return;
        }
        throw dataMismatch(data, type);
    }

    // complex_variableSizeArray_structure
    if (typeIndex === "0x88") {
        if (
            Array.isArray(data) &&
            (
                typeof type["elementId"] === "number" ||
                typeof type["elementId"] === "undefined"
            ) &&
            (
                typeof type["elementTag"] === "number" ||
                typeof type["elementTag"] === "undefined"
            )
        ) {
            const elementType = obtainElementType(type, "0x80");
            for (const element of data) {
                // null data is allowed
                if (!isNullElement(element)) {
                    checkDataAndType(element, elementType);
                }
            }
            return;
        }
        throw dataMismatch(data, type);
    }

    // complex_scalar_variantUnion
    if (typeIndex === "0x82") {
        // null data is allowed
        if (isNullElement(data)) {
            return;
        }
        if (typeof data === "object" && data !== null) {
            checkDataAndType(data["value"], data["type"]);
            return;
        }
        throw dataMismatch(data, type);
    }

    // complex_scalar_union
    if (typeIndex === "0x81") {
        if (
            typeof type["fields"] === "object" &&
            typeof type["name"] === "string" &&
            typeof data === "object" &&
            data !== null
        ) {
            if (data["index"] === UNSELECTED_UNION_INDEX) {
                return;
            }
            // only check the selected data and its type
            const selectedType = Object.values(type["fields"])[data["index"]];
            if (selectedType !== undefined) {
                checkDataAndType(data["value"], selectedType);
                return;
            }
        }
        throw dataMismatch(data, type);
    }

    // complex_scalar_structure
    if (typeIndex === "0x80") {
        if (
            typeof type["fields"] === "object" &&
            typeof type["name"] === "string" &&
            typeof data === "object" &&
            data !== null
        ) {
            // the fields of the data can be in any order
            const fields = Object.entries(type["fields"]);
            if (Object.keys(data).length === fields.length && fields.every(([fieldName]) => Object.hasOwn(data, fieldName))) {
                for (const [fieldName, fieldType] of fields) {
                    checkDataAndType(data[fieldName], fieldType);
                }
                return;
            }
        }
        throw dataMismatch(data, type);
    }

    // complex_scalar_boundedString
    if (typeIndex === "0x83") {
        // The size is a number of bytes, the encoder checks it. A received text cannot be measured
        // here: each byte that is not valid UTF-8 is 3 bytes long after it was decoded.
        if (
            typeOfData === "string" &&
            typeof type["size"] === "number" &&
            data.length <= type["size"]
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // string_fixedSizeArray
    if (typeIndex === "0x78") {
        if (
            Array.isArray(data) &&
            typeof type["size"] === "number" &&
            data.length === type["size"] &&
            arrayElementsSameType(data, "string") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // string_boundedSizeArray
    if (typeIndex === "0x70") {
        if (
            Array.isArray(data) &&
            typeof type["size"] === "number" &&
            data.length <= type["size"] &&
            arrayElementsSameType(data, "string") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // string_variableSizeArray
    if (typeIndex === "0x68") {
        if (
            Array.isArray(data) &&
            arrayElementsSameType(data, "string") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // string_scalar
    if (typeIndex === "0x60") {
        if (
            typeOfData === "string"
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // floatingPoint_fixedSizeArray_binary64
    // floatingPoint_fixedSizeArray_binary32
    // integer_fixedSizeArray_unsignedLong
    // integer_fixedSizeArray_unsignedInt
    // integer_fixedSizeArray_unsignedShort
    // integer_fixedSizeArray_unsignedByte
    // integer_fixedSizeArray_signedLong
    // integer_fixedSizeArray_signedInt
    // integer_fixedSizeArray_signedShort
    // integer_fixedSizeArray_signedByte
    if (
        typeIndex === "0x5b" ||
        typeIndex === "0x5a" ||
        typeIndex === "0x3f" ||
        typeIndex === "0x3e" ||
        typeIndex === "0x3d" ||
        typeIndex === "0x3c" ||
        typeIndex === "0x3b" ||
        typeIndex === "0x3a" ||
        typeIndex === "0x39" ||
        typeIndex === "0x38"
    ) {
        if (
            Array.isArray(data) &&
            typeof type["size"] === "number" &&
            data.length === type["size"] &&
            arrayElementsSameType(data, "number") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // floatingPoint_boundedSizeArray_binary64
    // floatingPoint_boundedSizeArray_binary32
    // integer_boundedSizeArray_unsignedLong
    // integer_boundedSizeArray_unsignedInt
    // integer_boundedSizeArray_unsignedShort
    // integer_boundedSizeArray_unsignedByte
    // integer_boundedSizeArray_signedLong
    // integer_boundedSizeArray_signedInt
    // integer_boundedSizeArray_signedShort
    // integer_boundedSizeArray_signedByte
    if (
        typeIndex === "0x53" ||
        typeIndex === "0x52" ||
        typeIndex === "0x37" ||
        typeIndex === "0x36" ||
        typeIndex === "0x35" ||
        typeIndex === "0x34" ||
        typeIndex === "0x33" ||
        typeIndex === "0x32" ||
        typeIndex === "0x31" ||
        typeIndex === "0x30"
    ) {
        if (
            Array.isArray(data) &&
            typeof type["size"] === "number" &&
            data.length <= type["size"] &&
            arrayElementsSameType(data, "number") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // floatingPoint_variableSizeArray_binary64
    // floatingPoint_variableSizeArray_binary32
    // integer_variableSizeArray_unsignedLong
    // integer_variableSizeArray_unsignedInt
    // integer_variableSizeArray_unsignedShort
    // integer_variableSizeArray_unsignedByte
    // integer_variableSizeArray_signedLong
    // integer_variableSizeArray_signedInt
    // integer_variableSizeArray_signedShort
    // integer_variableSizeArray_signedByte
    if (
        typeIndex === "0x4b" ||
        typeIndex === "0x4a" ||
        typeIndex === "0x2f" ||
        typeIndex === "0x2e" ||
        typeIndex === "0x2d" ||
        typeIndex === "0x2c" ||
        typeIndex === "0x2b" ||
        typeIndex === "0x2a" ||
        typeIndex === "0x29" ||
        typeIndex === "0x28"
    ) {
        if (
            Array.isArray(data) &&
            arrayElementsSameType(data, "number") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // floatingPoint_scalar_binary64
    // floatingPoint_scalar_binary32
    // integer_scalar_unsignedLong
    // integer_scalar_unsignedInt
    // integer_scalar_unsignedShort
    // integer_scalar_unsignedByte
    // integer_scalar_signedLong
    // integer_scalar_signedInt
    // integer_scalar_signedShort
    // integer_scalar_signedByte
    if (
        typeIndex === "0x43" ||
        typeIndex === "0x42" ||
        typeIndex === "0x27" ||
        typeIndex === "0x26" ||
        typeIndex === "0x25" ||
        typeIndex === "0x24" ||
        typeIndex === "0x23" ||
        typeIndex === "0x22" ||
        typeIndex === "0x21" ||
        typeIndex === "0x20"
    ) {
        if (
            typeOfData === "number" ||
            typeOfData === "bigint"
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // boolean_fixedSizeArray
    if (typeIndex === "0x18") {
        if (
            Array.isArray(data) &&
            typeof type["size"] === "number" &&
            data.length === type["size"] &&
            arrayElementsSameType(data, "boolean") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // boolean_boundedSizeArray
    if (typeIndex === "0x10") {
        if (
            Array.isArray(data) &&
            typeof type["size"] === "number" &&
            data.length <= type["size"] &&
            arrayElementsSameType(data, "boolean") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // boolean_variableSizeArray
    if (typeIndex === "0x8") {
        if (
            Array.isArray(data) &&
            arrayElementsSameType(data, "boolean") === true
        ) {
            return;
        }
        throw dataMismatch(data, type);
    }

    // boolean_scalar
    if (typeIndex === "0x0") {
        if (typeOfData === "boolean") {
            return;
        }
        throw dataMismatch(data, type);
    }

    // if not catched in above "if" 
    throw dataMismatch(data, type);
}

/**
 * Check if the first 10 elements of an array belong to the provided type.
 *
 * An image has millions of elements. A decoded array has only elements of one type, and the encoder checks each element
 * that it writes.
 */
const arrayElementsSameType = (data: any[], elementType: "number" | "bigint" | "string" | "boolean") => {
    // all elements in array must be of the same type

    if (data.length === 0) {
        return true;
    }

    const firstElementType = typeof data[0];
    if (elementType === "number") {
        if (firstElementType !== "number" && firstElementType !== "bigint") {
            return false;
        }
    } else {
        if (firstElementType !== elementType) {
            return false;
        }
    }

    return data.slice(0, 10).every(element => typeof element === firstElementType);
}

/**
 * Check if a type is legitimit.
 * 
 * @returns {void} if type is legal
 * 
 * @throws if the type is incorrect.
 */
export const checkType = (type: any) => {
    // guards that "type" is an object
    const typeIndex = type?.["typeIndex"];

    // mandatory "typeIndex"
    if (typeof typeIndex !== "string") {
        throw invalidType(type);
    }

    // optional "id" field
    if (
        typeof type["id"] !== "number" &&
        type["id"] !== undefined) {
        throw invalidType(type);
    }

    // optional "tag" field
    if (
        typeof type["tag"] !== "number" &&
        type["tag"] !== undefined) {
        throw invalidType(type);
    }

    // optional "sizeType" field
    if (
        type["sizeType"] !== SIZE_TYPE.size &&
        type["sizeType"] !== SIZE_TYPE.unsigned_short &&
        type["sizeType"] !== undefined) {
        throw invalidType(type);
    }

    // for each specific type:

    // complex_variableSizeArray_variantUnion
    if (typeIndex === "0x8a") {
        return;
    }

    // complex_variableSizeArray_union
    if (typeIndex === "0x89") {
        if (
            typeof type["name"] === "string" &&
            typeof type["fields"] === "object" &&
            (
                typeof type["elementId"] === "number" ||
                typeof type["elementId"] === "undefined"
            ) &&
            (
                typeof type["elementTag"] === "number" ||
                typeof type["elementTag"] === "undefined"
            )
        ) {
            checkFieldTypes(type);
            return;
        }
        throw invalidType(type);
    }

    // complex_variableSizeArray_structure
    if (typeIndex === "0x88") {
        if (
            typeof type["name"] === "string" &&
            typeof type["fields"] === "object" &&
            (
                typeof type["elementId"] === "number" ||
                typeof type["elementId"] === "undefined"
            ) &&
            (
                typeof type["elementTag"] === "number" ||
                typeof type["elementTag"] === "undefined"
            )
        ) {
            checkFieldTypes(type);
            return;
        }
        throw invalidType(type);
    }

    // complex_scalar_variantUnion
    if (typeIndex === "0x82") {
        return;
    }

    // complex_scalar_union
    if (typeIndex === "0x81") {
        if (
            typeof type["name"] === "string" &&
            typeof type["fields"] === "object"
        ) {
            checkFieldTypes(type);
            return;
        }
        throw invalidType(type);
    }

    // complex_scalar_structure
    if (typeIndex === "0x80") {
        if (
            typeof type["name"] === "string" &&
            typeof type["fields"] === "object"
        ) {
            checkFieldTypes(type);
            return;
        }
        throw invalidType(type);
    }


    // string_variableSizeArray
    // string_scalar
    // floatingPoint_variableSizeArray_binary64
    // floatingPoint_variableSizeArray_binary32
    // floatingPoint_scalar_binary64
    // floatingPoint_scalar_binary32
    // integer_variableSizeArray_unsignedLong
    // integer_variableSizeArray_unsignedInt
    // integer_variableSizeArray_unsignedShort
    // integer_variableSizeArray_unsignedByte
    // integer_variableSizeArray_signedLong
    // integer_variableSizeArray_signedInt
    // integer_variableSizeArray_signedShort
    // integer_variableSizeArray_signedByte
    // integer_scalar_unsignedLong
    // integer_scalar_unsignedInt
    // integer_scalar_unsignedShort
    // integer_scalar_unsignedByte
    // integer_scalar_signedLong
    // integer_scalar_signedInt
    // integer_scalar_signedShort
    // integer_scalar_signedByte
    // boolean_variableSizeArray
    // boolean_scalar
    if (
        typeIndex === "0x68" ||
        typeIndex === "0x60" ||
        typeIndex === "0x4b" ||
        typeIndex === "0x4a" ||
        typeIndex === "0x43" ||
        typeIndex === "0x42" ||
        typeIndex === "0x2f" ||
        typeIndex === "0x2e" ||
        typeIndex === "0x2d" ||
        typeIndex === "0x2c" ||
        typeIndex === "0x2b" ||
        typeIndex === "0x2a" ||
        typeIndex === "0x29" ||
        typeIndex === "0x28" ||
        typeIndex === "0x27" ||
        typeIndex === "0x26" ||
        typeIndex === "0x25" ||
        typeIndex === "0x24" ||
        typeIndex === "0x23" ||
        typeIndex === "0x22" ||
        typeIndex === "0x21" ||
        typeIndex === "0x20" ||
        typeIndex === "0x8" ||
        typeIndex === "0x0"
    ) {
        return;
    }

    // complex_scalar_boundedString
    // string_fixedSizeArray
    // string_boundedSizeArray
    // floatingPoint_fixedSizeArray_binary64
    // floatingPoint_fixedSizeArray_binary32
    // floatingPoint_boundedSizeArray_binary64
    // floatingPoint_boundedSizeArray_binary32
    // integer_fixedSizeArray_unsignedLong
    // integer_fixedSizeArray_unsignedInt
    // integer_fixedSizeArray_unsignedShort
    // integer_fixedSizeArray_unsignedByte
    // integer_fixedSizeArray_signedLong
    // integer_fixedSizeArray_signedInt
    // integer_fixedSizeArray_signedShort
    // integer_fixedSizeArray_signedByte
    // integer_boundedSizeArray_unsignedLong
    // integer_boundedSizeArray_unsignedInt
    // integer_boundedSizeArray_unsignedShort
    // integer_boundedSizeArray_unsignedByte
    // integer_boundedSizeArray_signedLong
    // integer_boundedSizeArray_signedInt
    // integer_boundedSizeArray_signedShort
    // integer_boundedSizeArray_signedByte
    // boolean_fixedSizeArray
    // boolean_boundedSizeArray
    if (
        typeIndex === "0x83" ||
        typeIndex === "0x78" ||
        typeIndex === "0x70" ||
        typeIndex === "0x5b" ||
        typeIndex === "0x5a" ||
        typeIndex === "0x53" ||
        typeIndex === "0x52" ||
        typeIndex === "0x3f" ||
        typeIndex === "0x3e" ||
        typeIndex === "0x3d" ||
        typeIndex === "0x3c" ||
        typeIndex === "0x3b" ||
        typeIndex === "0x3a" ||
        typeIndex === "0x39" ||
        typeIndex === "0x38" ||
        typeIndex === "0x37" ||
        typeIndex === "0x36" ||
        typeIndex === "0x35" ||
        typeIndex === "0x34" ||
        typeIndex === "0x33" ||
        typeIndex === "0x32" ||
        typeIndex === "0x31" ||
        typeIndex === "0x30" ||
        typeIndex === "0x18" ||
        typeIndex === "0x10"
    ) {
        if (typeof type["size"] === "number") {
            return;
        }
        throw invalidType(type);
    }

    // if not catched in above "if" 
    throw invalidType(type);
}

const checkFieldTypes = (type: any) => {
    for (const fieldType of Object.values(type["fields"])) {
        checkType(fieldType);
    }
}


// ------------------------- type index -----------------------------

export type type_typeIndex = `${typeIndexEnum}`;

export enum typeIndexEnum {
    // complex_fixedSizeArray_boundedString = "0x9b",
    // complex_fixedSizeArray_variantUnion = "0x9a",
    // complex_fixedSizeArray_union = "0x99",
    // complex_fixedSizeArray_structure = "0x98",
    // complex_boundedSizeArray_boundedString = "0x93",
    // complex_boundedSizeArray_variantUnion = "0x92",
    // complex_boundedSizeArray_union = "0x91",
    // complex_boundedSizeArray_structure = "0x90",
    // complex_variableSizeArray_boundedString = "0x8b",
    complex_variableSizeArray_variantUnion = "0x8a",
    complex_variableSizeArray_union = "0x89",
    complex_variableSizeArray_structure = "0x88",
    complex_scalar_boundedString = "0x83",
    complex_scalar_variantUnion = "0x82",
    complex_scalar_union = "0x81",
    complex_scalar_structure = "0x80",
    string_fixedSizeArray = "0x78",
    string_boundedSizeArray = "0x70",
    string_variableSizeArray = "0x68",
    string_scalar = "0x60",
    // floatingPoint_fixedSizeArray_binary128 = "0x5c",
    floatingPoint_fixedSizeArray_binary64 = "0x5b",
    floatingPoint_fixedSizeArray_binary32 = "0x5a",
    // floatingPoint_boundedSizeArray_binary128 = "0x54",
    floatingPoint_boundedSizeArray_binary64 = "0x53",
    floatingPoint_boundedSizeArray_binary32 = "0x52",
    // floatingPoint_variableSizeArray_binary128 = "0x4c",
    floatingPoint_variableSizeArray_binary64 = "0x4b",
    floatingPoint_variableSizeArray_binary32 = "0x4a",
    // floatingPoint_scalar_binary128 = "0x44",
    floatingPoint_scalar_binary64 = "0x43",
    floatingPoint_scalar_binary32 = "0x42",
    integer_fixedSizeArray_unsignedLong = "0x3f",
    integer_fixedSizeArray_unsignedInt = "0x3e",
    integer_fixedSizeArray_unsignedShort = "0x3d",
    integer_fixedSizeArray_unsignedByte = "0x3c",
    integer_fixedSizeArray_signedLong = "0x3b",
    integer_fixedSizeArray_signedInt = "0x3a",
    integer_fixedSizeArray_signedShort = "0x39",
    integer_fixedSizeArray_signedByte = "0x38",
    integer_boundedSizeArray_unsignedLong = "0x37",
    integer_boundedSizeArray_unsignedInt = "0x36",
    integer_boundedSizeArray_unsignedShort = "0x35",
    integer_boundedSizeArray_unsignedByte = "0x34",
    integer_boundedSizeArray_signedLong = "0x33",
    integer_boundedSizeArray_signedInt = "0x32",
    integer_boundedSizeArray_signedShort = "0x31",
    integer_boundedSizeArray_signedByte = "0x30",
    integer_variableSizeArray_unsignedLong = "0x2f",
    integer_variableSizeArray_unsignedInt = "0x2e",
    integer_variableSizeArray_unsignedShort = "0x2d",
    integer_variableSizeArray_unsignedByte = "0x2c",
    integer_variableSizeArray_signedLong = "0x2b",
    integer_variableSizeArray_signedInt = "0x2a",
    integer_variableSizeArray_signedShort = "0x29",
    integer_variableSizeArray_signedByte = "0x28",
    integer_scalar_unsignedLong = "0x27",
    integer_scalar_unsignedInt = "0x26",
    integer_scalar_unsignedShort = "0x25",
    integer_scalar_unsignedByte = "0x24",
    integer_scalar_signedLong = "0x23",
    integer_scalar_signedInt = "0x22",
    integer_scalar_signedShort = "0x21",
    integer_scalar_signedByte = "0x20",
    boolean_fixedSizeArray = "0x18",
    boolean_boundedSizeArray = "0x10",
    boolean_variableSizeArray = "0x8",
    boolean_scalar = "0x0",
}

