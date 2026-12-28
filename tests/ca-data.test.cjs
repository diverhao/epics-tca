// Channel Access data types, db_access.h of EPICS base
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { tca } = require("./support/epics-servers.cjs");
const { Dbr, Channel_DBR_TYPES: T } = tca;

const encode = (value, type) => Dbr.encodeBuffer(value, type).toString("hex");
const decode = (hex, type, count = 1) => {
    const dbr = new Dbr();
    dbr.decodeBuffer(Buffer.from(hex.replace(/ /g, ""), "hex"), type, count);
    return { ...dbr.getMeta(), value: dbr.getValue() };
};
const text = (string, size) => Buffer.concat([Buffer.from(string), Buffer.alloc(size)]).subarray(0, size).toString("hex");

test("values are written with the type of the record", () => {
    for (const [value, type, expected] of [
        [-2, T.DBR_SHORT, "fffe"], [1.5, T.DBR_FLOAT, "3fc00000"], [65535, T.DBR_ENUM, "ffff"], [-2, T.DBR_LONG, "fffffffe"], [1.5, T.DBR_DOUBLE, "3ff8000000000000"],
        // the server has only one type for signed and unsigned bytes
        [[-128, -1, 0, 127, 128, 255], T.DBR_CHAR, "80ff007f80ff"],
        // without the digits after the decimal point, as a cast in C
        [[1.9, -1.9], T.DBR_SHORT, "0001ffff"], ["-1.9", T.DBR_LONG, "ffffffff"],
        ["1e3", T.DBR_SHORT, "03e8"], [" 12 ", T.DBR_LONG, "0000000c"], [["1", "2"], T.DBR_SHORT, "00010002"],
    ]) {
        const padded = expected.padEnd(Math.ceil(expected.length / 16) * 16, "0");
        assert.equal(encode(value, type), padded, value + " as " + T[type]);
    }
});

test("a value that is not a number, or does not fit, is refused", () => {
    for (const [value, type] of [
        ["12abc", T.DBR_SHORT], ["", T.DBR_DOUBLE], ["abc", T.DBR_DOUBLE], ["1e999", T.DBR_DOUBLE], [NaN, T.DBR_LONG], [Infinity, T.DBR_SHORT],
        [32768, T.DBR_SHORT], [-1, T.DBR_ENUM], [65536, T.DBR_ENUM], [256, T.DBR_CHAR], [-129, T.DBR_CHAR], [2147483648, T.DBR_LONG],
        [[], T.DBR_DOUBLE], [[1, "2"], T.DBR_DOUBLE], [true, T.DBR_DOUBLE], [undefined, T.DBR_DOUBLE], [1, T.NOT_AVAILABLE], [1, T.DBR_TIME_DOUBLE],
    ]) {
        assert.throws(() => Dbr.encodeBuffer(value, type), String(value) + " as " + T[type]);
    }
});

test("each text ends with 0 and does not touch the next one", () => {
    assert.equal(encode(["abc", "d"], T.DBR_STRING), text("abc", 40) + text("d", 40));
    assert.equal(encode(3.5, T.DBR_STRING), text("3.5", 40));
    assert.equal(encode(["x".repeat(60), "ab"], T.DBR_STRING), text("x".repeat(39), 40) + text("ab", 40));
    // 2 bytes per character, only complete ones are sent
    assert.equal(encode(["\u00b5".repeat(39), "ab"], T.DBR_STRING), text("\u00b5".repeat(19), 40) + text("ab", 40));
});

test("a long array of texts is encoded in one pass", t => {
    const texts = Array.from({ length: 3000 }, (_, i) => "text " + i);
    const write = t.mock.method(Buffer.prototype, "write");
    const buffer = Dbr.encodeBuffer(texts, T.DBR_STRING);
    assert.equal(write.mock.callCount(), 3000);
    assert.equal(buffer.length, 3000 * 40);
    assert.equal(buffer.toString("utf8", 2999 * 40, 2999 * 40 + 9), "text 2999");
});

test("values are read with the type of the record", () => {
    assert.equal(decode("fffe 000000000000", T.DBR_SHORT).value, -2);
    assert.deepEqual(decode("017f80ff00000000", T.DBR_CHAR, 4).value, [1, 127, -128, -1]);
    assert.equal(decode("0003 0002 00000005 00000006 000000 c8", T.DBR_TIME_CHAR).value, -56);
    assert.equal(decode("ffff000000000000", T.DBR_ENUM).value, 65535);
    assert.deepEqual(decode(text("abc", 40) + text("d", 40), T.DBR_STRING, 2).value, ["abc", "d"]);
    assert.deepEqual(decode("", T.DBR_DOUBLE, 0).value, []);
    assert.deepEqual(decode("0003 0002 00000005 00000006 0000 0007", T.DBR_TIME_SHORT), { status: 3, severity: 2, secondsSinceEpoch: 5, nanoSeconds: 6, value: 7 });
});

test("limits that are not defined in the record are NaN, and the limits of bytes are signed", () => {
    const double = value => { const data = Buffer.alloc(8); data.writeDoubleBE(value); return data.toString("hex"); };
    const limits = [10, -10, NaN, 8, -8, NaN, 9, -9];
    assert.deepEqual(decode("0000 0000 ffff 0000" + text("mA", 8) + limits.map(double).join("") + double(1.5), T.DBR_CTRL_DOUBLE), {
        status: 0, severity: 0, precision: -1, padding: 0, units: "mA", value: 1.5,
        upper_display_limit: 10, lower_display_limit: -10, upper_alarm_limit: NaN, upper_warning_limit: 8,
        lower_warning_limit: -8, lower_alarm_limit: NaN, upper_ctrl_limit: 9, lower_ctrl_limit: -9,
    });
    const char = decode("0000 0000" + text("", 8) + "7f807e7d8281 7f80 00 fe" + "0000", T.DBR_CTRL_CHAR);
    assert.deepEqual(char, {
        status: 0, severity: 0, units: "", value: -2, upper_display_limit: 127, lower_display_limit: -128, upper_alarm_limit: 126,
        upper_warning_limit: 125, lower_warning_limit: -126, lower_alarm_limit: -127, upper_ctrl_limit: 127, lower_ctrl_limit: -128,
    });
});

test("the labels of an enum record", () => {
    const labels = ["Closed", "Open", ...Array(14).fill("")];
    const data = decode("0000 0000 0002" + labels.map(label => text(label, 26)).join("") + "0001", T.DBR_CTRL_ENUM);
    assert.deepEqual(data, { status: 0, severity: 0, number_of_string_used: 2, strings: labels, value: 1 });
});

test("a payload that is too short or has an unknown type is refused", () => {
    assert.throws(() => decode("0000000000000000", T.DBR_DOUBLE, 2));
    assert.throws(() => decode("0000000000000000", T.DBR_CTRL_ENUM));
    assert.throws(() => decode("0000000000000000", T.DBR_CLASS_NAME));
    assert.throws(() => decode("00000000", T.DBR_LONG));
});

test("an error of a CA server that is not known keeps its number", () => {
    const { ECA } = tca;
    assert.equal(ECA.decode(368).name, "ECA_NORDACCESS");
    const { name, severity } = ECA.decode(0x1ed);
    assert.match(name, /0x1ed/);
    assert.equal(severity, "5");
});
