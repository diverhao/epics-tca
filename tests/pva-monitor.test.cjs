// The updates of a PV Access subscription
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { until, connect, createContext, PVA, PvaServer, pvaMessage, uint32 } = require("./support/epics-servers.cjs");

const bytes = hex => Buffer.from(hex.replace(/ /g, ""), "hex");

test("a monitor tells which fields the server has left out updates for", async t => {
    const pva = await new PvaServer().start();
    // {value: double, alarm: {severity: int}}: the bits 1, 2 and 3
    pva.type = { value: "double", alarm: { severity: "int" } };
    pva.update = bytes("01 01 000000000000f03f 00000000 00");
    let subscription;
    pva.onRequest = (request, socket) => {
        if (request.command === PVA.MONITOR && request.subcommand === 0x44) subscription = { id: request.id, socket };
        return false;
    };
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    const updates = [];
    const monitor = await channel.createMonitorPva(undefined, "", monitor => {
        updates.push([monitor.getPvaData().value, Object.keys(monitor.getOverrunType()?.fields ?? {})]);
    });
    await until("the first value", () => updates.length === 1);
    const send = update => subscription.socket.write(pvaMessage(PVA.MONITOR, Buffer.concat([uint32(subscription.id), Buffer.from([0]), bytes(update)])));
    // nothing was left out, a value was, the severity was
    send("01 02 0000000000000040 00");
    send("01 02 0000000000000840 01 02");
    send("01 02 0000000000001040 01 08");
    await until("the updates", () => updates.length === 4);
    assert.deepEqual(updates, [[1, []], [2, []], [3, ["value"]], [4, ["alarm"]]]);
    monitor.destroyHard();
});
