const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CaServer, connect, createContext, tca } = require("./support/epics-servers.cjs");
const { Dbr } = tca;

test("NaN and Infinity from an IOC reach the callers", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    for (const value of [NaN, Infinity, -Infinity]) {
        ca.value = value;
        assert.equal((await channel.get(undefined, tca.Channel_DBR_TYPES.DBR_TIME_DOUBLE, 1)).value, value);
    }
});

test("a decoded waveform keeps its NaN elements, and the caller gets a copy", () => {
    const payload = Buffer.alloc(16 + 3 * 8);
    [1, NaN, Infinity].forEach((value, index) => payload.writeDoubleBE(value, 16 + index * 8));
    const dbr = new Dbr();
    dbr.decodeBuffer(payload, tca.Channel_DBR_TYPES.DBR_TIME_DOUBLE, 3);
    assert.deepEqual(dbr.getValue(), [1, NaN, Infinity]);
    dbr.getValue().push(4);
    dbr.getMeta().severity = 3;
    assert.equal(dbr.getValue().length, 3);
    assert.equal(dbr.getMeta().severity, 0);
});
