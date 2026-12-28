const { test } = require("node:test");
const assert = require("node:assert/strict");

const folder = "../lib/PvaData";
const { ENDIAN } = require(`${folder}/PvaMethods.js`);
const { PvRequest } = require(`${folder}/PvRequest.js`);

const hex = text => Buffer.from(text.replaceAll(/\s+/g, ""), "hex");
const struct = (fields, name = "") => ({ typeIndex: "0x80", name, fields });
const int = { typeIndex: "0x22" }, long = { typeIndex: "0x23" }, double = { typeIndex: "0x43" }, string = { typeIndex: "0x60" };
const put = (request, type, values, endian = ENDIAN.LITTLE) => PvRequest.encodePvRequestDataWithValue(request, type, values, endian);

test("a PUT numbers its fields by the type of the PV, not by the request", () => {
    const alarm = struct({ severity: int, status: int, message: string });
    const scalar = struct({ value: int, alarm, control: struct({ limitLow: int, limitHigh: int }) });
    const choice = struct({ value: struct({ index: int, choices: { typeIndex: "0x68" } }), alarm });
    const device = struct({ setpoint: int, enable: int });
    // the members of a union and of the elements of an array do not have bits
    const union = { typeIndex: "0x81", name: "", fields: { p: int, q: int } };
    const image = struct({ value: union, list: { ...union, typeIndex: "0x88" }, choices: { ...union, typeIndex: "0x89" }, uniqueId: int });

    assert.deepEqual(put("value", scalar, [7]), hex("01 02 07000000"));
    assert.deepEqual(put("value.index", choice, [7]), hex("01 04 07000000"));
    assert.deepEqual(put("setpoint", device, [7]), hex("01 02 07000000"));
    assert.deepEqual(put("enable", device, [7]), hex("01 04 07000000"));
    assert.deepEqual(put("control.limitHigh", scalar, [7]), hex("02 0001 07000000"));
    assert.deepEqual(put("uniqueId", image, [7]), hex("01 10 07000000"));
    // a complete structure has only one bit
    assert.deepEqual(put("control", scalar, [{ limitHigh: 2, limitLow: 1 }]), hex("01 40 01000000 02000000"));
    // some servers answer with a type that contains only the requested fields
    assert.deepEqual(put("control.limitHigh", struct({ control: struct({ limitHigh: int }) }), [7]), hex("01 04 07000000"));
});

test("a PUT to a far field uses the byte order of the message in its mask", () => {
    const type = struct(Object.fromEntries(Array.from({ length: 80 }, (_, ii) => [`f${ii + 1}`, int])));
    assert.deepEqual(put("f63", type, [7], ENDIAN.BIG), hex("08 8000000000000000 00000007"));
    assert.deepEqual(put("f63", type, [7], ENDIAN.LITTLE), hex("08 0000000000000080 07000000"));
    assert.deepEqual(put("f70", type, [7], ENDIAN.BIG), hex("09 0000000000000000 40 00000007"));
});

test("several values belong to the requested fields in the order of the request", () => {
    const type = struct({ a: struct({ b: int, c: int }), d: int });
    for (const request of ["a.b,d,a.c", "a{b},d,a.c", " field( a.b , d , a.c ) "]) {
        const { bitSets, pvRequestData } = PvRequest.decodePvRequestDataWithValue(request, type, [1, 2, 3]);
        assert.deepEqual(bitSets, [2, 4, 3]);
        assert.deepEqual(pvRequestData, { a: { b: 1, c: 3 }, d: 2 });
    }
    // the order on the wire is the one of the type
    assert.deepEqual(put("d,a{b,c}", type, [1, 2, 3]), hex("01 1c 02000000 03000000 01000000"));
});

test("a PUT keeps 64-bit integers, NaN and non-ASCII text", () => {
    assert.deepEqual(put("value", struct({ value: long }), [9007199254740993n], ENDIAN.BIG), hex("01 02 0020000000000001"));
    assert.deepEqual(put("value", struct({ value: double }), [NaN], ENDIAN.BIG), hex("01 02 7ff8000000000000"));
    assert.deepEqual(put("value", struct({ value: double }), [-Infinity], ENDIAN.BIG), hex("01 02 fff0000000000000"));
    assert.deepEqual(put("value", struct({ value: string }), ["5 \u00b5m"]), hex("01 02 05 3520c2b56d"));
});

test("a PUT that does not fit the PV is refused before it is sent", () => {
    const type = struct({ value: { typeIndex: "0x81", name: "", fields: { p: int } }, list: { typeIndex: "0x88", name: "", fields: { p: int } }, x: int });
    for (const request of ["y", "x.p", "value.p", "list.p", "toString", ""]) {
        assert.throws(() => put(request, type, [1]), /is not found in the type of the PV/, request);
    }
    assert.throws(() => put("x", type, []), /has 1 fields, but there are 0 values/);
    assert.throws(() => put("x,x", type, [1, 2]), /more than once/);
    assert.throws(() => put("record[process=true]field(x)", type, [1]), /cannot have options/);
    assert.throws(() => put("x", type, ["1"]), /0x22: got string/);
    assert.throws(() => put("x", type, [NaN]), /NaN/);
    assert.throws(() => put("x", struct({ x: { typeIndex: "0x2a" } }), [[1, NaN]]), /NaN/);
});

test("requests for fields and record options have the bytes of pvAccess", () => {
    const encode = request => PvRequest.encodePvRequest(request, ENDIAN.LITTLE);
    const name = text => Buffer.from([text.length, ...Buffer.from(text)]).toString("hex");
    const node = (...children) => `8000${children.length.toString(16).padStart(2, "0")}${children.join("")}`;
    const field = (text, ...children) => name(text) + node(...children);

    assert.deepEqual(encode("  "), hex("80 00 00"));
    assert.deepEqual(encode("field(  )"), hex(node(field("field"))));
    assert.deepEqual(encode("val ue,ab c"), hex(node(field("field", field("value"), field("abc")))));
    const nested = node(field("field", field("value"), field("abc", field("def", field("ghi"), field("jkl")), field("opq"))));
    assert.deepEqual(encode("value,abc{def{ghi,jkl},opq}"), hex(nested));
    assert.deepEqual(encode("field(value,abc.def.ghi,abc.def.jkl,abc.opq)"), hex(nested));

    const options = (...pairs) => name("_options") + node(...pairs.map(([key]) => name(key) + "60"));
    assert.deepEqual(encode("record[pipeline=true,queueSize=4]field(value)"),
        hex(node(name("record") + node(options(["pipeline"], ["queueSize"])), field("field", field("value"))) + name("true") + name("4")));
    assert.deepEqual(encode("record[process=true]"), hex(node(name("record") + node(options(["process"]))) + name("true")));
    assert.deepEqual(encode("abc[def=ghi,jkl=mno],def"),
        hex(node(field("field", name("abc") + node(options(["def"], ["jkl"])), field("def"))) + name("ghi") + name("mno")));
});

test("a request that is not complete does not ask for the whole PV", () => {
    const encode = request => PvRequest.encodePvRequest(request, ENDIAN.LITTLE);
    for (const request of [
        "value[", "value{", "value]", "value}", "{value}", "a,,b", "a..b", ".a", ",", "a{b", "a{b]}", "field(value", "field(value)x", "field(a)field(b)",
        "record[queueSize=8]value", "record[queueSize=8", "record[queueSize=8]field(value", "record[a=1]field(b[)", "(value)",
    ]) {
        assert.throws(() => encode(request), /is not valid/, request);
    }
    for (const request of ["", "field()", "record[queueSize=8]field()", "value,", "a{b,c{d}},e.f", "a.b{c}", "a[x=1]{b[y=2]},c[z=3]", "a[x=1].b", "NAME-1:x"]) {
        assert.doesNotThrow(() => encode(request), request);
    }
});

test("a field cannot be requested twice", () => {
    for (const request of ["abc.def,abc.def.ghi", "abc.def.ghi,abc", "abc,abc", "field(a{b,b})"]) {
        assert.throws(() => PvRequest.encodePvRequest(request, ENDIAN.LITTLE), /more than once/, request);
    }
    assert.doesNotThrow(() => PvRequest.encodePvRequest("abc.def.ghi,abc.def.opq,abc.AAA,abcd", ENDIAN.LITTLE));
});
