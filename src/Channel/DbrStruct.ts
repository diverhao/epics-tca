import type { type_dbr_meta_all } from "./Channel";

type type_field = "int" | "uint" | "float" | "double" | "string" | "string[]";

export type type_dbr_meta_field = {
    name: keyof type_dbr_meta_all;
    type: type_field;
    // both in byte
    size: number;
    offset: number;
};

type type_dbr_value_field = {
    type: "int" | "uint" | "float" | "double" | "string";
    // both in byte, "offset" is the size of the meta data and the padding in front of the values
    size: number;
    offset: number;
};

const status: type_dbr_meta_field[] = [
    { name: "status", type: "uint", size: 2, offset: 0 },
    { name: "severity", type: "uint", size: 2, offset: 2 },
];

const timeStamp: type_dbr_meta_field[] = [
    { name: "secondsSinceEpoch", type: "uint", size: 4, offset: 4 },
    { name: "nanoSeconds", type: "uint", size: 4, offset: 8 },
];

const units = (offset: number): type_dbr_meta_field => ({ name: "units", type: "string", size: 8, offset: offset });

const precision: type_dbr_meta_field[] = [
    { name: "precision", type: "int", size: 2, offset: 4 },
    { name: "padding", type: "uint", size: 2, offset: 6 },
];

/**
 * The limits have the type of the value and follow each other. The control limits are only in the DBR_CTRL types.
 */
const limits = (type: type_field, size: number, offset: number): type_dbr_meta_field[] => ([
    "upper_display_limit", "lower_display_limit",
    "upper_alarm_limit", "upper_warning_limit", "lower_warning_limit", "lower_alarm_limit",
    "upper_ctrl_limit", "lower_ctrl_limit",
] as const).map((name, index) => ({ name: name, type: type, size: size, offset: offset + index * size }));

const enumStrings: type_dbr_meta_field[] = [
    { name: "number_of_string_used", type: "uint", size: 2, offset: 4 },
    { name: "strings", type: "string[]", size: 416, offset: 6 }, // 16 x 26
];

const NUMBER_OF_CTRL_LIMITS = 2;

/** Meta data of a DBR_GR type, from the one of the DBR_CTRL type */
const graphic = (control: type_dbr_meta_field[]) => control.slice(0, -NUMBER_OF_CTRL_LIMITS);

const controlShort = [...status, units(4), ...limits("int", 2, 12)];
const controlFloat = [...status, ...precision, units(8), ...limits("float", 4, 16)];
const controlChar = [...status, units(4), ...limits("int", 1, 12)];
const controlLong = [...status, units(4), ...limits("int", 4, 12)];
const controlDouble = [...status, ...precision, units(8), ...limits("double", 8, 16)];

const stringValue = (offset: number): type_dbr_value_field => ({ type: "string", size: 40, offset: offset });
const shortValue = (offset: number): type_dbr_value_field => ({ type: "int", size: 2, offset: offset });
const floatValue = (offset: number): type_dbr_value_field => ({ type: "float", size: 4, offset: offset });
const enumValue = (offset: number): type_dbr_value_field => ({ type: "uint", size: 2, offset: offset });
// The server uses this type for signed and unsigned bytes. They are read as signed ones, as in caget (tool_lib.c) and Phoebus.
const charValue = (offset: number): type_dbr_value_field => ({ type: "int", size: 1, offset: offset });
const longValue = (offset: number): type_dbr_value_field => ({ type: "int", size: 4, offset: offset });
const doubleValue = (offset: number): type_dbr_value_field => ({ type: "double", size: 8, offset: offset });

/**
 * Layout of the payload of each DBR type, defined in db_access.h of EPICS base. The index is the DBR type.
 */
export const dbrStructs: { meta: type_dbr_meta_field[], value: type_dbr_value_field }[] = [
    { meta: [], value: stringValue(0) }, // DBR_STRING
    { meta: [], value: shortValue(0) }, // DBR_INT, DBR_SHORT
    { meta: [], value: floatValue(0) }, // DBR_FLOAT
    { meta: [], value: enumValue(0) }, // DBR_ENUM
    { meta: [], value: charValue(0) }, // DBR_CHAR
    { meta: [], value: longValue(0) }, // DBR_LONG
    { meta: [], value: doubleValue(0) }, // DBR_DOUBLE

    { meta: status, value: stringValue(4) }, // DBR_STS_STRING
    { meta: status, value: shortValue(4) }, // DBR_STS_INT, DBR_STS_SHORT
    { meta: status, value: floatValue(4) }, // DBR_STS_FLOAT
    { meta: status, value: enumValue(4) }, // DBR_STS_ENUM
    { meta: status, value: charValue(5) }, // DBR_STS_CHAR
    { meta: status, value: longValue(4) }, // DBR_STS_LONG
    { meta: status, value: doubleValue(8) }, // DBR_STS_DOUBLE

    { meta: [...status, ...timeStamp], value: stringValue(12) }, // DBR_TIME_STRING
    { meta: [...status, ...timeStamp], value: shortValue(14) }, // DBR_TIME_INT, DBR_TIME_SHORT
    { meta: [...status, ...timeStamp], value: floatValue(12) }, // DBR_TIME_FLOAT
    { meta: [...status, ...timeStamp], value: enumValue(14) }, // DBR_TIME_ENUM
    { meta: [...status, ...timeStamp], value: charValue(15) }, // DBR_TIME_CHAR
    { meta: [...status, ...timeStamp], value: longValue(12) }, // DBR_TIME_LONG
    { meta: [...status, ...timeStamp], value: doubleValue(16) }, // DBR_TIME_DOUBLE

    { meta: status, value: stringValue(4) }, // DBR_GR_STRING
    { meta: graphic(controlShort), value: shortValue(24) }, // DBR_GR_INT, DBR_GR_SHORT
    { meta: graphic(controlFloat), value: floatValue(40) }, // DBR_GR_FLOAT
    { meta: [...status, ...enumStrings], value: enumValue(422) }, // DBR_GR_ENUM
    { meta: graphic(controlChar), value: charValue(19) }, // DBR_GR_CHAR
    { meta: graphic(controlLong), value: longValue(36) }, // DBR_GR_LONG
    { meta: graphic(controlDouble), value: doubleValue(64) }, // DBR_GR_DOUBLE

    { meta: status, value: stringValue(4) }, // DBR_CTRL_STRING
    { meta: controlShort, value: shortValue(28) }, // DBR_CTRL_INT, DBR_CTRL_SHORT
    { meta: controlFloat, value: floatValue(48) }, // DBR_CTRL_FLOAT
    { meta: [...status, ...enumStrings], value: enumValue(422) }, // DBR_CTRL_ENUM
    { meta: controlChar, value: charValue(21) }, // DBR_CTRL_CHAR
    { meta: controlLong, value: longValue(44) }, // DBR_CTRL_LONG
    { meta: controlDouble, value: doubleValue(80) }, // DBR_CTRL_DOUBLE
];
