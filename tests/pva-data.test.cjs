const { test } = require("node:test");
const assert = require("node:assert/strict");

const folder = "../lib/PvaData";
const { ENDIAN, createSizeBuffer, readSize } = require(`${folder}/PvaMethods.js`);
const { decodeBitSets, decodeData, decodeStatus, getDecodingDataNewOffset } = require(`${folder}/DataDecoder.js`);
const { encodeBitSets, encodeData } = require(`${folder}/DataEncoder.js`);
const { decodeType, getDecodingTypeNewOffset, reduceStructTypeWithBitSets, setPvaTypesRegistry } = require(`${folder}/TypeDecoder.js`);
const { encodeType } = require(`${folder}/TypeEncoder.js`);
const { PvRequest } = require(`${folder}/PvRequest.js`);

const hex = text => Buffer.from(text.replaceAll(/\s+/g, ""), "hex");
const struct = (fields, name = "") => ({ typeIndex: "0x80", name, fields });
const boolean = { typeIndex: "0x0" }, short = { typeIndex: "0x21" }, int = { typeIndex: "0x22" }, long = { typeIndex: "0x23" },
    uint = { typeIndex: "0x26" }, float = { typeIndex: "0x42" }, double = { typeIndex: "0x43" }, string = { typeIndex: "0x60" };
const union = { typeIndex: "0x81", name: "", fields: { p: int, q: string } };

/** Every cut in the buffer must be noticed, a decoder that reads beyond the end returns invented data. */
const assertTruncationThrows = (decode, buffer, label) => {
    for (let length = 0; length < buffer.length; length++) {
        assert.throws(() => decode(buffer.subarray(0, length)), undefined, `${label} cut after ${length} bytes`);
    }
};

// The bytes come from pvxs 1.4: to_wire() of the type and to_wire_full() of the value, once in each byte order.
const pvxsVectors = [
    {
        name: "union without a selected member and non-ASCII string",
        type: struct({ u: union, codec: string, uniqueId: uint }, "demo"),
        typeHex: "800464656d6f03017581000201702201716005636f6465636008756e69717565496426",
        data: { u: { index: -1, value: undefined }, codec: "\u00b0C", uniqueId: 7 },
        little: "ff 03c2b043 07000000",
        big: "ff 03c2b043 00000007",
    },
    {
        name: "union with a selected member",
        type: struct({ u: union, codec: string, uniqueId: uint }, "demo"),
        typeHex: "800464656d6f03017581000201702201716005636f6465636008756e69717565496426",
        data: { u: { index: 1, value: "\u00b5m" }, codec: "\u00b0C", uniqueId: 7 },
        little: "01 03c2b56d 03c2b043 07000000",
        big: "01 03c2b56d 03c2b043 00000007",
    },
    {
        name: "all scalar types",
        type: struct({
            b: boolean, i8: { typeIndex: "0x20" }, u8: { typeIndex: "0x24" }, i16: short, u16: { typeIndex: "0x25" }, i32: int, u32: uint,
            i64: long, u64: { typeIndex: "0x27" }, f: float, d: double, s: string,
        }, "all_t"),
        typeHex: "8005616c6c5f740c0162000269382002753824036931362103753136250369333222037533322603693634230375363427016642016443017360",
        data: {
            b: true, i8: -128, u8: 255, i16: -32768, u16: 65535, i32: -2147483648, u32: 4294967295,
            i64: -9007199254740993n, u64: 18446744073709551615n, f: -0.25, d: NaN, s: "\u00b0C",
        },
        little: "01 80 ff 0080 ffff 00000080 ffffffff ffffffffffffdfff ffffffffffffffff 000080be 000000000000f87f 03c2b043",
        big: "01 80 ff 8000 ffff 80000000 ffffffff ffdfffffffffffff ffffffffffffffff be800000 7ff8000000000000 03c2b043",
    },
    {
        name: "arrays of all scalar types",
        type: struct({
            b: { typeIndex: "0x8" }, i8: { typeIndex: "0x28" }, u8: { typeIndex: "0x2c" }, i16: { typeIndex: "0x29" }, u16: { typeIndex: "0x2d" },
            i32: { typeIndex: "0x2a" }, u32: { typeIndex: "0x2e" }, i64: { typeIndex: "0x2b" }, u64: { typeIndex: "0x2f" },
            f: { typeIndex: "0x4a" }, d: { typeIndex: "0x4b" }, s: { typeIndex: "0x68" },
        }),
        typeHex: "80000c016208026938280275382c0369313629037531362d036933322a037533322e036936342b037536342f01664a01644b017368",
        data: {
            b: [true, false], i8: [-128, 127], u8: [0, 255], i16: [-32768, 258], u16: [65535, 258], i32: [-2147483648, 16909060], u32: [4294967295, 16909060],
            i64: [-9223372036854775808n, 9007199254740993n], u64: [18446744073709551615n, 9007199254740993n], f: [1.5, -0.25], d: [NaN, -Infinity, 0.1], s: ["", "\u00b5A"],
        },
        little: `02 0100 02 807f 02 00ff 02 0080 0201 02 ffff 0201 02 00000080 04030201 02 ffffffff 04030201
            02 0000000000000080 0100000000002000 02 ffffffffffffffff 0100000000002000 02 0000c03f 000080be
            03 000000000000f87f 000000000000f0ff 9a9999999999b93f 02 00 03c2b541`,
        big: `02 0100 02 807f 02 00ff 02 8000 0102 02 ffff 0102 02 80000000 01020304 02 ffffffff 01020304
            02 8000000000000000 0020000000000001 02 ffffffffffffffff 0020000000000001 02 3fc00000 be800000
            03 7ff8000000000000 fff0000000000000 3fb999999999999a 02 00 03c2b541`,
    },
    {
        name: "arrays of structures and unions with null elements",
        type: struct({ s: { typeIndex: "0x88", name: "", fields: { a: short, b: float } }, u: { ...union, typeIndex: "0x89" }, last: int }),
        typeHex: "80000301738880000201612101624201758981000201702201716004" + "6c61737422",
        data: { s: [{ a: 1, b: 22 }, {}, { a: -2, b: 33 }], u: [{ index: 1, value: "x" }, {}, { index: 0, value: 5 }], last: 9 },
        little: "03 01 0100 0000b041 00 01 feff 00000442 03 01 010178 00 01 00 05000000 09000000",
        big: "03 01 0001 41b00000 00 01 fffe 42040000 03 01 010178 00 01 00 00000005 00000009",
    },
    {
        name: "arrays of structures, unions and variant unions with null elements",
        type: struct({
            s: { typeIndex: "0x88", name: "", fields: { a: short, b: float } }, u: { ...union, typeIndex: "0x89" },
            any: { typeIndex: "0x8a" }, one: { typeIndex: "0x82" }, last: int,
        }),
        typeHex: "80000501738880000201612101624201758981000201702201716003616e798a036f6e6582046c61737422",
        data: {
            s: [{ a: 1, b: 22 }, {}, { a: -2, b: 33 }],
            u: [{ index: 1, value: "x" }, {}, { index: 0, value: 5 }],
            any: [{ type: int, value: 7 }, {}, { type: struct({ t: string }, "in"), value: { t: "hi" } }],
            one: {}, // null
            last: 9,
        },
        little: `03 01 0100 0000b041 00 01 feff 00000442 03 01 010178 00 01 00 05000000
            03 01 22 07000000 00 01 8002696e01017460 026869 ff 09000000`,
        big: `03 01 0001 41b00000 00 01 fffe 42040000 03 01 010178 00 01 00 00000005
            03 01 22 00000007 00 01 8002696e01017460 026869 ff 00000009`,
        decodeOnly: true,
    },
];

for (const { name, type, typeHex, data, little, big, decodeOnly } of pvxsVectors) {
    test(`types and values are the same as in pvxs: ${name}`, () => {
        for (const [endian, dataHex] of [[ENDIAN.LITTLE, little], [ENDIAN.BIG, big]]) {
            const typeBuffer = hex(typeHex);
            assert.deepEqual(decodeType(typeBuffer, 0, endian), type);
            assert.equal(getDecodingTypeNewOffset(), typeBuffer.length);
            assert.deepEqual(encodeType(type, endian), typeBuffer);
            assertTruncationThrows(part => decodeType(part, 0, endian), typeBuffer, "type");

            const dataBuffer = hex(dataHex);
            const surrounded = Buffer.concat([Buffer.from([9, 9, 9]), dataBuffer, Buffer.from([9])]);
            assert.deepEqual(decodeData(type, surrounded, 3, endian), data);
            assert.equal(getDecodingDataNewOffset(), 3 + dataBuffer.length);
            assertTruncationThrows(part => decodeData(type, part, 0, endian), dataBuffer, "data");
            if (!decodeOnly) assert.deepEqual(encodeData(type, data, endian), dataBuffer);
        }
    });
}

test("an update of an areaDetector image is decoded", () => {
    const dimension = { typeIndex: "0x88", name: "dimension_t", fields: { size: int, offset: int, fullSize: int, binning: int, reverse: boolean } };
    const time = struct({ secondsPastEpoch: long, nanoseconds: int, userTag: int }, "time_t");
    const attribute = { typeIndex: "0x88", name: "epics:nt/NTAttribute:1.0", fields: { name: string, value: { typeIndex: "0x82" }, descriptor: string, sourceType: int, source: string } };
    const value = { typeIndex: "0x81", name: "", fields: { booleanValue: { typeIndex: "0x8" }, byteValue: { typeIndex: "0x28" }, shortValue: { typeIndex: "0x29" } } };
    const codec = struct({ name: string, parameters: { typeIndex: "0x82" } }, "codec_t");
    const type = struct({ value, codec, compressedSize: long, uncompressedSize: long, dimension, uniqueId: int, dataTimeStamp: time, attribute, timeStamp: time }, "epics:nt/NTNDArray:1.0");
    // a 10 x 10 image, captured from the simulation detector
    const buffer = hex(`
        026400000000ffffffffffffffffffff00000000000000000000ffffffffffffffffffffffffffffffff00000000ffffffffffffffffffffffffffff
        ffff00000000ffffffffffffffffffffffffffffffff00000000ffffffffffffffffffffffffffffffff0000ffffffffffffffffffffffffffffffff
        ffff0000ffffffffffffffffffffffffffffffffffff0000ffffffffffffffffffffffffffffffffffff0000ffffffffffffffffffffffffffffffff
        ffff00000000000000000000ffffffffffffffffffff00ff6400000000000000640000000000000002010a000000000000000a000000010000000001
        0a000000000000000a0000000100000000c6ffffff8bb1966800000000485f620500000000010109436f6c6f724d6f646522000000000a436f6c6f72
        206d6f646500000000008bb1966800000000b876620500000000`);
    const data = decodeData(type, buffer, 0, ENDIAN.LITTLE);
    assert.equal(getDecodingDataNewOffset(), buffer.length);
    assert.equal(data.value.index, 2);
    assert.equal(data.value.value.length, 100);
    assert.deepEqual(data.value.value.slice(0, 12), [0, 0, -1, -1, -1, -1, -1, 0, 0, 0, 0, 0]);
    assert.deepEqual(data.dimension[1], { size: 10, offset: 0, fullSize: 10, binning: 1, reverse: false });
    assert.equal(data.uniqueId, -58);
    assert.deepEqual(data.attribute, [{ name: "ColorMode", value: { type: int, value: 0 }, descriptor: "Color mode", sourceType: 0, source: "" }]);
    assert.deepEqual(data.timeStamp, { secondsPastEpoch: 1754706315n, nanoseconds: 90339000, userTag: 0 });
});

// pvxs does not support them, pvData writes no size in front of a fixed size array
test("fixed and bounded size arrays and bounded strings", () => {
    for (const [type, typeHex, data, dataHex] of [
        [{ typeIndex: "0x3a", size: 2 }, "3a02", [1, 2], "00000001 00000002"],
        [{ typeIndex: "0x32", size: 5 }, "3205", [1, 2], "02 00000001 00000002"],
        [{ typeIndex: "0x5b", size: 1 }, "5b01", [-2], "c000000000000000"],
        [{ typeIndex: "0x18", size: 3 }, "1803", [true, false, true], "010001"],
        [{ typeIndex: "0x10", size: 3 }, "1003", [true], "0101"],
        [{ typeIndex: "0x78", size: 2 }, "7802", ["\u00b5", "b"], "02c2b5 0162"],
        [{ typeIndex: "0x70", size: 2 }, "7002", ["b"], "01 0162"],
        [{ typeIndex: "0x83", size: 300 }, "83fe0000012c", "abc", "03616263"],
    ]) {
        assert.deepEqual(decodeType(hex(typeHex), 0, ENDIAN.BIG), type);
        assert.deepEqual(encodeType(type, ENDIAN.BIG), hex(typeHex));
        assert.deepEqual(encodeData(type, data, ENDIAN.BIG), hex(dataHex));
        assert.deepEqual(decodeData(type, hex(dataHex), 0, ENDIAN.BIG), data);
        assertTruncationThrows(part => decodeData(type, part, 0, ENDIAN.BIG), hex(dataHex), typeHex);
    }
    // more elements than allowed
    assert.throws(() => decodeData({ typeIndex: "0x34", size: 1 }, hex("020102"), 0, ENDIAN.BIG), /0x34 with size 1.*array of 2 elements/);
    assert.throws(() => encodeData({ typeIndex: "0x3c", size: 3 }, [1, 2], ENDIAN.BIG), /0x3c/);
    // the limit of a string is in bytes, bytes that are not UTF-8 are accepted when they are received
    const twoBytes = { typeIndex: "0x83", size: 2 };
    assert.throws(() => encodeData(twoBytes, "\u00b0C", ENDIAN.BIG), /3 bytes does not fit/);
    assert.equal(decodeData(twoBytes, hex("02b043"), 0, ENDIAN.BIG), "\ufffdC");
    assert.throws(() => decodeData(twoBytes, hex("03616263"), 0, ENDIAN.BIG), /0x83 with size 2/);
});

test("change masks have the byte order of pvxs and pvData, also around the long size prefix", () => {
    const zeros = count => "00".repeat(count);
    for (const [bits, little, big] of [
        [[], "00", "00"],
        [[0], "0101", "0101"],
        [[8, 55], "07 00010000000080", "07 00010000000080"],
        // full 8 bytes are one 64-bit word
        [[1, 8, 63], "08 0201000000000080", "08 8000000000000102"],
        [[1, 64, 70], "09 0200000000000000 41", "09 0000000000000002 41"],
        [[3, 63, 66, 130], "11 0800000000000080 0400000000000000 04", "11 8000000000000008 0000000000000004 04"],
        [[2016], `fd ${zeros(252)} 01`, `fd ${zeros(252)} 01`],
        [[2031], `fefe000000 ${zeros(253)} 80`, `fe000000fe ${zeros(253)} 80`],
        [[2032], `feff000000 ${zeros(254)} 01`, `fe000000ff ${zeros(254)} 01`],
    ]) {
        for (const [endian, text] of [[ENDIAN.LITTLE, little], [ENDIAN.BIG, big]]) {
            const buffer = hex(text);
            assert.deepEqual(encodeBitSets(bits, endian), buffer);
            assert.deepEqual(decodeBitSets(Buffer.concat([Buffer.from([1]), buffer]), 1, endian), bits);
            assert.equal(getDecodingDataNewOffset(), buffer.length + 1);
            assert.throws(() => decodeBitSets(buffer.subarray(0, buffer.length - 1), 0, endian));
        }
    }
});

test("sizes use one byte below 254 and the prefix 0xfe above", () => {
    for (const [size, text] of [[0, "00"], [253, "fd"], [254, "fe000000fe"], [255, "fe000000ff"], [0x12345678, "fe12345678"], [0xffffffff, "feffffffff"]]) {
        assert.deepEqual(createSizeBuffer(size, ENDIAN.BIG), hex(text));
        assert.deepEqual(readSize(hex(text), 0, ENDIAN.BIG), { size, nextOffset: text.length / 2 });
    }
    for (const size of [-1, 1.5, NaN, 2 ** 32]) assert.throws(() => createSizeBuffer(size, ENDIAN.BIG), /Failed to encode size/);
    // 0xff means "null", there is no number behind it
    assert.throws(() => readSize(hex("00ff000000ff"), 1, ENDIAN.BIG), /prefix 0xff at offset 1/);

    const longString = "\u00b5".repeat(200);
    const buffer = encodeData(string, longString, ENDIAN.LITTLE);
    assert.deepEqual(buffer.subarray(0, 5), hex("fe90010000"));
    assert.equal(decodeData(string, buffer, 0, ENDIAN.LITTLE), longString);
});

test("a structure can have more than 253 fields", () => {
    for (const count of [253, 254, 300]) {
        const names = Array.from({ length: count }, (_, ii) => `f${ii}`);
        const type = struct(Object.fromEntries(names.map(name => [name, int])));
        const typeBuffer = encodeType(type, ENDIAN.LITTLE);
        assert.deepEqual(typeBuffer.subarray(0, 4), count < 254 ? hex("8000fd02") : hex(`8000fe${count === 254 ? "fe" : "2c"}`));
        assert.deepEqual(decodeType(typeBuffer, 0, ENDIAN.LITTLE), type);
        const data = Object.fromEntries(names.map((name, ii) => [name, ii]));
        assert.deepEqual(decodeData(type, encodeData(type, data, ENDIAN.LITTLE), 0, ENDIAN.LITTLE), data);
    }
});

test("a null string of a Java server is an empty string", () => {
    assert.equal(decodeData(string, hex("ff01"), 0, ENDIAN.BIG), "");
    assert.equal(getDecodingDataNewOffset(), 1);
    assert.deepEqual(decodeStatus(hex("02ffff"), 0, ENDIAN.BIG), { type: 2, message: "", callTree: "" });
    assert.deepEqual(decodeType(hex("80ff010161 22".replaceAll(" ", "")), 0, ENDIAN.BIG), struct({ a: int }));
});

test("a status is one byte or has a message and a call tree", () => {
    assert.deepEqual(decodeStatus(hex("ff"), 0, ENDIAN.BIG), { type: 0xff });
    assert.deepEqual(decodeStatus(hex("010261620163"), 0, ENDIAN.BIG), { type: 1, message: "ab", callTree: "c" });
    assert.throws(() => decodeStatus(hex("00"), 0, ENDIAN.BIG));
    assert.throws(() => decodeStatus(hex("040000"), 0, ENDIAN.BIG), /Status/);
});

test("a wrong union member and wrong elements are refused with a reason", () => {
    assert.throws(() => decodeData(union, hex("0200"), 0, ENDIAN.BIG), /has 2 members, member 2 does not exist/);
    // an element that is present but has no selected member, or no type, is a null element
    assert.deepEqual(decodeData({ ...union, typeIndex: "0x89" }, hex("02 01ff 01000000 0007"), 0, ENDIAN.BIG), [{}, { index: 0, value: 7 }]);
    assert.deepEqual(decodeData({ typeIndex: "0x8a" }, hex("02 01ff 0122 00000007"), 0, ENDIAN.BIG), [{}, { type: int, value: 7 }]);
    assert.throws(() => encodeData(union, { index: 5, value: 1 }, ENDIAN.BIG), /0x81/);
    assert.throws(() => encodeData(double, "abc", ENDIAN.BIG), /0x43: got string/);
    assert.throws(() => encodeData(struct({ a: int }), { b: 1 }, ENDIAN.BIG), /fields \[a\].*fields \[b\]/);
    assert.throws(() => encodeData(struct({ a: int }), null, ENDIAN.BIG), /0x80/);
    // Buffer.writeDoubleLE() would write null as 0
    assert.throws(() => encodeData({ typeIndex: "0x4b" }, [...Array(1000).fill(1.5), null], ENDIAN.BIG), /Element 1000/);
    // an array of variant unions can be read, but not written
    assert.throws(() => encodeData({ typeIndex: "0x8a" }, [{ type: int, value: 7 }], ENDIAN.BIG), /not supported/);
    assert.throws(() => decodeType(hex("8000010161ff"), 0, ENDIAN.BIG), /Field a/);
    assert.throws(() => decodeType(hex("99"), 0, ENDIAN.BIG), /0x99/);
});

test("a wrong number of elements fails at once instead of filling the memory", () => {
    for (const typeIndex of ["0x88", "0x89"]) {
        for (const text of ["03", "fe7fffffff", "fe7fffffff00"]) {
            assert.throws(() => decodeData({ ...union, typeIndex }, hex(text), 0, ENDIAN.BIG));
        }
    }
    for (const typeIndex of ["0x2c", "0x4b", "0x68", "0x8a", "0x8"]) {
        assert.throws(() => decodeData({ typeIndex }, hex("fe7fffffff"), 0, ENDIAN.BIG));
    }
});

test("a variant union without a value is not the same as false", () => {
    const type = struct({ any: { typeIndex: "0x82" }, last: boolean });
    for (const [bytes, any] of [["ff", {}], ["0000", { type: boolean, value: false }], ["0001", { type: boolean, value: true }]]) {
        for (const endian of [ENDIAN.LITTLE, ENDIAN.BIG]) {
            assert.deepEqual(decodeData(type, hex(bytes + "01"), 0, endian), { any, last: true });
            assert.deepEqual(encodeData(type, { any, last: true }, endian), hex(bytes + "01"));
        }
    }
});

test("a field can have the name of a property of all objects", () => {
    const name = text => Buffer.from([text.length, ...Buffer.from(text)]).toString("hex");
    for (const special of ["__proto__", "constructor", "toString"]) {
        const type = decodeType(hex(`80 00 02 ${name(special)} 80 00 01 ${name(special)} 22 ${name("value")} 22`), 0, ENDIAN.BIG);
        assert.deepEqual(Object.keys(type.fields), [special, "value"]);
        const data = decodeData(type, hex("00000001 0000002a"), 0, ENDIAN.BIG);
        assert.equal(getDecodingDataNewOffset(), 8);
        assert.equal(data.value, 42);
        assert.equal(Object.getOwnPropertyDescriptor(Object.getOwnPropertyDescriptor(data, special).value, special).value, 1);
        assert.deepEqual(Object.keys(reduceStructTypeWithBitSets(type, [2]).fields), [special]);
        // the whole structure 0, the special structure 1, its field 2, value 3
        assert.deepEqual(PvRequest.encodePvRequestDataWithValue("value", type, [42], ENDIAN.BIG), hex("01 08 0000002a"));
        assert.deepEqual(PvRequest.encodePvRequestDataWithValue(`${special}.${special}`, type, [1], ENDIAN.BIG), hex("01 04 00000001"));
        assert.deepEqual(PvRequest.encodePvRequest(`${special}.x`, ENDIAN.BIG),
            hex(`80 00 01 ${name("field")} 80 00 01 ${name(special)} 80 00 01 ${name("x")} 80 00 00`));
    }
    assert.throws(() => decodeType(hex("80 00 02 0161 22 0161 22"), 0, ENDIAN.BIG), /field a twice/);
});

test("each element of an array of texts must be a text", () => {
    for (let ii = 0; ii < 20; ii++) {
        assert.throws(() => encodeData({ typeIndex: "0x68" }, [...Array(99).fill("x"), [65, 66]], ENDIAN.BIG), /object/);
    }
});

test("the fields of a structure can be written in any order", () => {
    assert.deepEqual(encodeData(struct({ a: int, b: string }), { b: "x", a: 1 }, ENDIAN.BIG), hex("00000001 0178"));
});

test("a type that was sent once is found by its ID and is not modified by an array that uses it", () => {
    const registry = {};
    setPvaTypesRegistry({ getPvaTypesRegistry: () => registry });
    const inner = "80 00 01 0161 22";
    // {first: struct with ID 5, list: array of the same struct}
    const type = decodeType(hex(`80 00 02 05${Buffer.from("first").toString("hex")} fd0005 ${inner} 04${Buffer.from("list").toString("hex")} 88 fe0005`), 0, ENDIAN.BIG);
    assert.deepEqual(type.fields.first, { ...struct({ a: int }), id: 5 });
    assert.deepEqual(type.fields.list, { typeIndex: "0x88", name: "", fields: { a: int }, elementId: 5 });
    assert.deepEqual(decodeType(hex("fe0005"), 0, ENDIAN.BIG), { ...struct({ a: int }), id: 5 });
    assert.equal(getDecodingTypeNewOffset(), 3);
    assert.throws(() => decodeType(hex("fe0006"), 0, ENDIAN.BIG), /ID 6/);
    setPvaTypesRegistry({ getPvaTypesRegistry: () => ({}) });
});

test("the type of an update contains only the changed fields and the original type stays as it is", () => {
    // bits: value 1, alarm 2 (severity 3, status 4), image 5, list 6, display 7 (form 8 (index 9), units 10)
    const form = struct({ index: int });
    const type = struct({
        value: double, alarm: struct({ severity: int, status: int }), image: union, list: { ...union, typeIndex: "0x88" }, display: struct({ form, units: string }),
    }, "top");
    const before = structuredClone(type);
    const reduce = bits => reduceStructTypeWithBitSets(type, bits);

    assert.deepEqual(reduce([]), struct({}, "top"));
    assert.equal(reduce([0]), type);
    assert.deepEqual(reduce([1, 4]), struct({ value: double, alarm: struct({ status: int }) }, "top"));
    assert.deepEqual(reduce([10, 5]), struct({ image: union, display: struct({ units: string }) }, "top"));
    // a structure stands for all its fields, with or without their own bits
    assert.deepEqual(reduce([2, 3]), struct({ alarm: type.fields.alarm }, "top"));
    assert.deepEqual(reduce([6, 9]), struct({ list: type.fields.list, display: struct({ form }) }, "top"));
    // the mask is rounded up to whole bytes
    assert.deepEqual(reduce([8, 11, 15]), struct({ display: struct({ form }) }, "top"));
    assert.throws(() => reduceStructTypeWithBitSets(double, [1]), /0x43/);
    assert.deepEqual(type, before);
});
