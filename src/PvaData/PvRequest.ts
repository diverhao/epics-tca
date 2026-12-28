import { encodeBitSets, encodeData } from "./DataEncoder";
import { typeIndexEnum } from "./PvaData_typeEncoding";
import { ENDIAN, setField } from "./PvaMethods";
import { countBits, reduceStructTypeWithBitSets } from "./TypeDecoder";


export class PvRequest {

    // -------------------- encode/decode pv request string -------------------

    /**
     * Decode a PV request string, obtain the type defined by this pv request 
     * and the data that is enclodsed in it.
     * 
     * The result of this funciton is fed into the encodePvRequest to generate 
     * the buffer of the "FieldDesc pvRequestIF" and "PVField pvRequest"
     * 
     * The returned type has 2 possible top-level fields: "record" and "field", the "record" has
     * one field named as "_options" which contains the record types.
     * 
     * The returned data has 2 types: one is for the "record", one is for the "field". 
     * The values in the "record" are always string, the values in "field" are always empty object {}.
     * 
     * @returns {{type: any, value: any}} where type is type definition of the pv request,
     *                                    value is the data for this type definition, the data is 
     *                                    from the "record" part of the pv request
     * 
     */
    static decodePvRequest = (pvRequestString: string) => {

        const type: Record<string, any> = {
            typeIndex: "0x80",
            name: "",
            fields: {}
        }

        const data: Record<string, any> = {};

        const str = pvRequestString.replaceAll(/\s+/g, "");

        // special case, empty pvRequestString
        // it can be correctly encoded using the code below, but there are additional fields
        // added to the buffer, instead, we can simply use an empty type defined above to represent it
        if (str === "") {
            return {
                type: type,
                value: data,
            };
        }

        // field() is after record[], no comma in between
        const recordPart = /^record\[([^[\]]*)\](?=field\(|$)/.exec(str);
        const fieldPart = str.substring(recordPart?.[0].length ?? 0);
        const fieldStr = this.removeFieldBrackets(fieldPart);
        if (!this.isFieldList(fieldStr)) {
            throw new Error(`PV request "${pvRequestString}" is not valid`);
        }

        if (recordPart !== null) {
            const record = this.extractPvRequestRecordTypeAndData(recordPart[1]);
            type["fields"]["record"] = record["type"];
            data["record"] = record["data"];
        }

        if (fieldPart !== "") {
            // options in [] do not matter for the overlapping
            this.checkOverlappedFields(this.obtainFieldPaths(fieldStr.replaceAll(/\[.*?\]/g, "")), pvRequestString);
            const field = this.extractPvRequestFieldTypeAndData(fieldStr);
            type["fields"]["field"] = field["type"];
            data["field"] = field["data"];
        }

        return {
            type: type,
            value: data,
        };

    }

    /**
     * "field(value,alarm)" --> "value,alarm"
     */
    private static removeFieldBrackets = (str: string): string => {
        return /^field\(.*\)$/.test(str) ? str.slice("field(".length, -1) : str;
    }

    /**
     * If the text is empty or a list like "value,timeStamp[a=b]{nanoseconds,userTag},alarm.severity".
     *
     * In any other text a name could get lost. A request without any name asks for all fields of the PV.
     */
    private static isFieldList = (str: string): boolean => {
        const name = "[^\\[\\]{}(),.]+";
        const path = `${name}(\\.${name})*`;
        const list = `(${path}(,${path})*,?)?`;
        // both follow a name, and only a separator can come after them
        const options = /(?<=[^,.{])\[[^[\]]*\](?=[,.{}]|$)/g;
        const innerList = new RegExp(`(?<=[^,.{])\\{${list}\\}(?=[,.{}]|$)`, "g");
        let rest = str.replaceAll(options, "");
        while (rest.search(innerList) !== -1) {
            rest = rest.replaceAll(innerList, "");
        }
        return new RegExp(`^${list}$`).test(rest);
    }

    /**
     * "value,timeStamp{nanoseconds,userTag},alarm.severity" --> 
     * [["value"], ["timeStamp", "nanoseconds"], ["timeStamp", "userTag"], ["alarm", "severity"]]
     */
    private static obtainFieldPaths = (str: string): string[][] => {
        return this.splitPvRequestStr(str).flatMap(requestStr => {
            const start = requestStr.indexOf("{");
            if (start === -1) {
                return [[requestStr]];
            }
            const fieldName = requestStr.substring(0, start);
            const subFieldsStr = requestStr.substring(start + 1, requestStr.lastIndexOf("}"));
            return this.obtainFieldPaths(subFieldsStr).map(path => [fieldName, ...path]);
        });
    }

    /**
     * @throws when a field is requested twice, for example "alarm,alarm.severity"
     */
    private static checkOverlappedFields = (fieldPaths: string[][], pvRequestString: string) => {
        const names = fieldPaths.map(path => path.join("."));
        names.forEach((name, ii) => {
            if (names.some((other, jj) => ii !== jj && (other === name || other.startsWith(`${name}.`)))) {
                throw new Error(`PV request "${pvRequestString}" asks for the field "${name}" more than once`);
            }
        });
    }

    static encodePvRequest = (pvRequestString: string, endian: ENDIAN) => {
        const typeAndValue = this.decodePvRequest(pvRequestString);
        return encodeData({ typeIndex: typeIndexEnum.complex_scalar_variantUnion, }, typeAndValue, endian);
    }

    // ---- record[...] ------

    /**
     * "name1=value1,name2=value2,name3=value3"
     * 
     * The result is a variant union data buffer, which is composed of a struct type buffer and 
     * a data buffer of this struct.
     * 
     * The top field of the struct is always "_options", all its fields are of type "0x60" (string)
     * 
     * If this pv request record is on the top level, we need to add 
     * 
     */
    private static extractPvRequestRecordTypeAndData = (str: string) => {

        const typeOptions: Record<string, any> = {};
        const dataOptions: Record<string, any> = {};
        const type: Record<string, any> = {
            typeIndex: "0x80",
            name: "",
            fields: {
                _options: { // no "record"
                    typeIndex: "0x80",
                    name: "",
                    fields: typeOptions, // reference to above options struct
                }
            }
        };
        const data = {
            _options: dataOptions
        }
        const pairsArray = str.split(",");
        for (let pair of pairsArray) {
            const pairArray = pair.split("=");
            const key = pairArray[0];

            const typeValue = { typeIndex: "0x60" };
            typeOptions[key] = typeValue; // modify options object

            const dataValue = pairArray[1];
            dataOptions[key] = dataValue; // modify options object
        }

        return {
            type: type,
            data: data,
        };

    }

    // -------- field(...) --------

    /**
     * "alarm,timeStamp,power.value"
     * 
     * "alarm,timeStamp[algorithm=onChange,causeMonitor=false],power{value,alarm}"
     * 
     * "alarm,timeStamp[causeMonitor=true],power.value"
     * 
     * "power.value" === "field(power{value})" === "field(power.value)"
     */
    private static extractPvRequestFieldTypeAndData = (str: string) => {
        const requestStrs = this.splitPvRequestStr(str);
        const type: Record<string, any> = {
            typeIndex: "0x80",
            name: "",
            fields: {
                // fieldName: {typeIndex: "0x80", name: "", fields: {}}
            },
        };

        const data: Record<string, any> = {};


        for (let i = 0; i < requestStrs.length; i++) {

            let requestStr = requestStrs[i];
            let fieldName = "";

            let squareBracketCount = 0;
            let curlyBracketCount = 0;
            let squareBracketStart = 0; // top-level square bracket starting position
            let curlyBracketStart = 0; // top-level square bracket starting position

            for (let ii = 0; ii < requestStr.length; ii++) {

                // encounter any bracket or reach the end of the string
                if ((requestStr[ii] === "{" || requestStr[ii] === "[" || requestStr[ii] === "}" || requestStr[ii] === "]") || ii === requestStr.length - 1) {

                    // get the name
                    if (fieldName === "" && curlyBracketCount === 0 && squareBracketCount === 0 && (requestStr[ii] === "{" || requestStr[ii] === "[" || ii === requestStr.length - 1)) {
                        if (ii === requestStr.length - 1) {
                            ii++;
                        }
                        fieldName = requestStr.substring(0, ii);
                        if (!Object.hasOwn(data, fieldName)) {
                            setField(type["fields"], fieldName, { typeIndex: "0x80", name: "", fields: {} });
                            setField(data, fieldName, {});
                        }
                    }

                    // update bracket counts and start locations for brackets
                    if (requestStr[ii] === "{") {
                        if (curlyBracketCount === 0 && squareBracketCount === 0) {
                            curlyBracketStart = ii;
                        }
                        curlyBracketCount++;
                    } else if (requestStr[ii] === "}") {
                        curlyBracketCount--;
                    } else if (requestStr[ii] === "[") {
                        if (curlyBracketCount === 0 && squareBracketCount === 0) {
                            squareBracketStart = ii;
                        }
                        squareBracketCount++;
                    } else if (requestStr[ii] === "]") {
                        squareBracketCount--;
                    }

                    if (requestStr[ii] == "}" && squareBracketCount === 0 && curlyBracketCount === 0) {
                        // end of top-level {}
                        const childStr = requestStr.substring(curlyBracketStart + 1, ii);
                        const fieldTypeAndData = this.extractPvRequestFieldTypeAndData(childStr);
                        const fieldType = fieldTypeAndData["type"]["fields"];
                        const fieldData = fieldTypeAndData["data"];
                        type["fields"][fieldName]["fields"] = this.deepMerge(type["fields"][fieldName]["fields"], fieldType);
                        data[fieldName] = this.deepMerge(data[fieldName], fieldData);
                    } else if (requestStr[ii] == "]" && squareBracketCount === 0 && curlyBracketCount === 0) {
                        // end of top-level []
                        const childStr = requestStr.substring(squareBracketStart + 1, ii);
                        const recordTypeAndData = this.extractPvRequestRecordTypeAndData(childStr);
                        const recordType = recordTypeAndData["type"];
                        const recordData = recordTypeAndData["data"];
                        type["fields"][fieldName]["fields"]["_options"] = recordType["fields"]["_options"];
                        data[fieldName]["_options"] = recordData["_options"];
                    }
                }

            }
        }
        return {
            type: type,
            data: data,
        };
    }

    private static deepMerge = (obj1: any, obj2: any) => {
        const result = { ...obj1 };

        for (const key in obj2) {
            if (obj2[key] && typeof obj2[key] === 'object') {
                setField(result, key, this.deepMerge(obj1[key] || {}, obj2[key]));
            } else {
                result[key] = obj2[key];
            }
        }

        return result;
    }

    private static splitPvRequestStr = (str: string) => {

        str = str.replaceAll(/\s+/g, "");
        if (!str.endsWith(",")) {
            str = str + ",";
        }

        const result: string[] = [];
        let bracketCount = 0;
        let start = 0;
        for (let ii = 0; ii < str.length; ii++) {
            if (str[ii] === "[" || str[ii] === "{") {
                bracketCount++;
            } else if (str[ii] === "]" || str[ii] === "}") {
                bracketCount--;
            } else if (str[ii] === ",") {
                if (bracketCount === 0) {
                    result.push(str.substring(start, ii));
                    start = ii + 1;
                }
            }
        }

        for (let ii = 0; ii < result.length; ii++) {
            let bracketCount = 0;
            let dotCount = 0;
            let subStr = result[ii];
            for (let jj = 0; jj < subStr.length; jj++) {
                if (subStr[jj] === "[" || subStr[jj] === "{") {
                    bracketCount++;
                } else if (subStr[jj] === "]" || subStr[jj] === "}") {
                    bracketCount--;
                } else if (subStr[jj] === ".") {
                    if (bracketCount === 0) {
                        result[ii] = result[ii].substring(0, jj) + "{" + result[ii].substring(jj + 1);
                        dotCount++;
                    }
                }
            }
            for (let kk = 0; kk < dotCount; kk++) {
                result[ii] = result[ii] + "}";
            }
        }

        return result;
    }

    // ------------------- values of a PUT request ---------------------------

    /**
     * Create a buffer that holds 
     * 
     *  (1) the bitsets, i.e. the numbers of the requested fields in the PV's type, and 
     * 
     *  (2) the values of these fields
     * 
     * @param {string} pvRequest fields that are written, for example "value" or "control.limitLow,control.limitHigh"
     * 
     * @param {any} type The type in the reply of the server to the INIT message of this PUT. The server
     *                   reads the bitsets against this type, which can be smaller than the type of the PV.
     * 
     * @param {any[]} values one value for each requested field, in the same order
     */
    static encodePvRequestDataWithValue = (pvRequest: string, type: any, values: any[], endian: ENDIAN) => {
        const { bitSets, reducedType, pvRequestData } = this.decodePvRequestDataWithValue(pvRequest, type, values);
        return Buffer.concat([encodeBitSets(bitSets, endian), encodeData(reducedType, pvRequestData, endian)]);
    }

    /**
     * Obtain the bitsets, the type and the data of a PUT request, see encodePvRequestDataWithValue()
     * 
     * @throws when a requested field is not in the type, or when the number of values is wrong
     */
    static decodePvRequestDataWithValue = (pvRequest: string, type: any, values: any[]) => {
        // should not contain record
        if (pvRequest.includes("[") || pvRequest.includes("]")) {
            throw new Error(`PV request "${pvRequest}" of a PUT operation cannot have options`);
        }

        const fieldPaths = this.obtainFieldPaths(this.removeFieldBrackets(pvRequest.replaceAll(/\s+/g, "")));
        this.checkOverlappedFields(fieldPaths, pvRequest);
        if (fieldPaths.length !== values.length) {
            throw new Error(`PV request "${pvRequest}" has ${fieldPaths.length} fields, but there are ${values.length} values`);
        }

        const bitSets = fieldPaths.map(path => this.findFieldBit(type, path));
        const pvRequestData: Record<string, any> = {};
        fieldPaths.forEach((path, ii) => this.assignFieldValue(pvRequestData, path, values[ii]));

        return {
            bitSets: bitSets,
            reducedType: reduceStructTypeWithBitSets(type, bitSets),
            pvRequestData: pvRequestData,
        };
    }

    /**
     * Find the number of a field in the bitsets of a type. The fields are counted from the top, bit 0
     * is the whole structure.
     * 
     * @throws when the type does not have this field. A member of a union or of a structure array does
     *         not have its own bit, it cannot be written alone.
     */
    private static findFieldBit = (type: any, path: string[]): number => {
        let bit = 0;
        let structType = type;
        for (const name of path) {
            if (structType["typeIndex"] !== "0x80" || !Object.hasOwn(structType["fields"], name)) {
                throw new Error(`Field "${path.join(".")}" is not found in the type of the PV`);
            }
            bit++;
            for (const [fieldName, fieldType] of Object.entries<Record<string, any>>(structType["fields"])) {
                if (fieldName === name) {
                    break;
                }
                bit = bit + countBits(fieldType);
            }
            structType = structType["fields"][name];
        }
        return bit;
    }

    private static assignFieldValue = (data: Record<string, any>, path: string[], value: any) => {
        let struct = data;
        for (const name of path.slice(0, -1)) {
            if (!Object.hasOwn(struct, name)) {
                setField(struct, name, {});
            }
            struct = struct[name];
        }
        setField(struct, path[path.length - 1], value);
    }
}
