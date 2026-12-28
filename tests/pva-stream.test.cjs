// TCP delivers the messages of a PVA server in chunks of any size, and the server may split a message in segments.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { built } = require("./support/library.cjs");
const { tca, until, settle, connect, createContext, PVA, PvaServer, pvaMessage, pvaType, uint32, statusOk } = require("./support/epics-servers.cjs");
const { ReceiveBuffer } = built("TCPTransport/ReceiveBuffer");

const arrayType = { value: "double[]" };
/** One update of a waveform. All bytes of the data are 0xff or 0x03, the worst case for a reader that takes data for a header. */
function waveform(subscription, count, fill = 0xff, bigEndian = false) {
    const id = Buffer.alloc(4);
    const size = Buffer.alloc(5);
    size[0] = 0xfe;
    if (bigEndian) {
        id.writeUInt32BE(subscription);
        size.writeUInt32BE(count, 1);
    } else {
        id.writeUInt32LE(subscription);
        size.writeUInt32LE(count, 1);
    }
    return Buffer.concat([id, Buffer.from([0, 1, 2]), size, Buffer.alloc(count * 8, fill), Buffer.from([0])]);
}

/** A transport that is not connected, with one subscription of a waveform. */
async function receiver(t) {
    const context = await createContext(t);
    const transport = new tca.TCPTransport(context, 1, "127.0.0.1", 1, "pva");
    const updates = [];
    const type = { typeIndex: "0x80", name: "", fields: { value: { typeIndex: "0x4b" } } };
    let data;
    transport.addMonitor({
        getSubscriptionId: () => 5, getPvaType: () => type, setPvaData: value => { data = value; }, getPvaData: () => data,
        getState: () => tca.ChannelMonitor_STATES.SUBSCRIBED, getPromises: () => new tca.Promises(),
        getListener: () => () => updates.push(data.value.length),
    });
    return { transport, updates };
}

test("a PVA stream can be cut at every position", async t => {
    const { transport, updates } = await receiver(t);
    const stream = Buffer.concat([
        pvaMessage(PVA.MONITOR, waveform(5, 1)), pvaMessage(2, Buffer.alloc(0), 0x41),
        // the byte order is a property of each message
        pvaMessage(PVA.MONITOR, waveform(5, 2, 0x03, true), 0xc0), pvaMessage(PVA.MONITOR, waveform(5, 3, 0x03)),
    ]);
    for (let cut = 1; cut < stream.length; cut++) {
        transport.messageHandler(stream.subarray(0, cut));
        transport.messageHandler(stream.subarray(cut));
        assert.deepEqual(updates.splice(0), [1, 2, 3], "cut at " + cut);
    }
    for (const size of [1, 2, 3, 7, 8]) {
        for (let offset = 0; offset < stream.length; offset += size) transport.messageHandler(stream.subarray(offset, offset + size));
        assert.deepEqual(updates.splice(0), [1, 2, 3], "chunks of " + size);
    }
    assert.equal(transport.getEndian(), tca.ENDIAN.LITTLE, "data must not change the byte order");
    transport.messageHandler(pvaMessage(2, Buffer.alloc(0), 0xc1));
    assert.equal(transport.getEndian(), tca.ENDIAN.BIG);
});

test("the segments of a PVA message are put together, also with control messages in between", async t => {
    const { transport, updates } = await receiver(t);
    const payload = waveform(5, 100);
    const segments = [
        pvaMessage(PVA.MONITOR, payload.subarray(0, 10), 0x50), pvaMessage(2, Buffer.alloc(0), 0x41),
        pvaMessage(PVA.MONITOR, payload.subarray(10, 500), 0x70), pvaMessage(PVA.MONITOR, payload.subarray(500), 0x60),
    ];
    for (const segment of segments) transport.messageHandler(segment);
    transport.messageHandler(Buffer.concat([...segments, pvaMessage(PVA.MONITOR, waveform(5, 1))]));
    assert.deepEqual(updates, [100, 100, 1]);
    assert.equal(tca.TCPTransport_STATES[transport.getState()], "NOT_CONNECTED");
});

test("the segments of a PVA message do not fill the memory without an end", async t => {
    const { transport } = await receiver(t);
    // 256 MB each, all of them are the same memory. The limit for one message is 1 GB.
    const segment = Buffer.alloc(8 + 2 ** 28);
    for (const [index, flags] of [0x50, 0x70, 0x70, 0x70, 0x70].entries()) {
        assert.equal(tca.TCPTransport_STATES[transport.getState()], "NOT_CONNECTED", `after ${index} segments`);
        pvaMessage(PVA.MONITOR, Buffer.alloc(0), flags).copy(segment);
        segment.writeUInt32LE(2 ** 28, 4);
        transport.messageHandler(segment);
    }
    assert.equal(tca.TCPTransport_STATES[transport.getState()], "DESTROYED");
});

for (const [description, ...messages] of [
    ["a header without the magic number", Buffer.alloc(8, 1)],
    ["a segment without the first one", pvaMessage(PVA.MONITOR, Buffer.alloc(4), 0x60)],
    ["a message inside of another one", pvaMessage(PVA.MONITOR, Buffer.alloc(4), 0x50), pvaMessage(PVA.MONITOR, Buffer.alloc(4))],
    ["segments of different messages", pvaMessage(PVA.MONITOR, Buffer.alloc(4), 0x50), pvaMessage(PVA.GET, Buffer.alloc(4), 0x60)],
]) {
    test("a PVA connection is replaced after " + description, async t => {
        const pva = await new PvaServer().start();
        const context = await createContext(t, { pva });
        const channel = await connect(t, context, "A", "pva");
        const good = pvaMessage(PVA.ECHO);
        for (const socket of pva.tcp.connections) socket.write(Buffer.concat([good, ...messages, Buffer.alloc(100, 1)]));
        await until("the damaged connection stays open", () => channel.getStateStr() === "SEARCHING");
        await connect(t, context, "A", "pva");
        assert.equal(pva.tcp.accepted, 2);
    });
}

test("a type is also learned from the reply to a subscription that is closed already", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    const inits = [];
    pva.onRequest = (request, socket) => {
        if (request.command !== PVA.MONITOR || request.subcommand !== 8) return false;
        inits.push([request.id, socket]);
        return true;
    };
    const closed = channel.createMonitorPva(undefined, "value");
    const values = [];
    const open = channel.createMonitorPva(undefined, "value", monitor => { values.push(monitor.getPvaData().value); });
    await until("no subscription", () => inits.length === 2);
    channel.getMonitors()[0].destroyHard();
    assert.equal(await closed, undefined);
    await until("not cancelled", () => pva.requested(PVA.DESTROY_REQUEST).length === 1);
    // 0xfd: a type with an ID, 0xfe: the type with this ID
    const [[firstID, socket], [secondID]] = inits;
    socket.write(pvaMessage(PVA.MONITOR, Buffer.concat([uint32(firstID), Buffer.from([8]), statusOk, Buffer.from([0xfd, 1, 0]), pvaType(pva.type)])));
    socket.write(pvaMessage(PVA.MONITOR, Buffer.concat([uint32(secondID), Buffer.from([8]), statusOk, Buffer.from([0xfe, 1, 0])])));
    assert.ok(await open);
    assert.deepEqual(values, [1.5]);
});

test("a type that is defined in a GET reply is known for the next message", async t => {
    const pva = await new PvaServer().start();
    pva.type = { value: "any" };
    // no fields changed
    pva.update = Buffer.from([0, 0]);
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    const updates = [];
    const monitor = await channel.createMonitorPva(undefined, "", monitor => { updates.push(monitor.getPvaData()); });
    pva.onRequest = ({ command, id, subcommand }, socket) => {
        if (command !== PVA.GET || subcommand !== 0x40) return false;
        // both messages arrive together. 0xfd: a type with an ID, 0xfe: the type with this ID
        socket.write(Buffer.concat([
            pvaMessage(PVA.GET, Buffer.concat([uint32(id), Buffer.from([0x40]), statusOk, Buffer.from([1, 2, 0xfd, 1, 0]), pvaType({ x: "int" }), uint32(7)])),
            pvaMessage(PVA.MONITOR, Buffer.concat([uint32(monitor.getSubscriptionId()), Buffer.from([0, 1, 2, 0xfe, 1, 0]), uint32(8), Buffer.from([0])])),
        ]));
        return true;
    };
    assert.deepEqual((await channel.getPva()).value.value, { x: 7 });
    await until("the update is lost", () => updates.length === 2);
    assert.deepEqual(updates[1].value.value, { x: 8 });
});

test("a large message is joined once, when it is complete", async t => {
    let calls = 0;
    const buffer = new ReceiveBuffer(data => { calls++; return tca.splitCaMessage(data); });
    const header = tca.generateCAHeader(1, 1e6, 20, 1e5, 1, 2);
    const message = Buffer.concat([header, Buffer.alloc(1e6, 7)]);
    const received = [];
    const stream = Buffer.concat([message, message.subarray(0, 30)]);
    for (let offset = 0; offset < stream.length; offset += 1000) received.push(...buffer.add(stream.subarray(offset, offset + 1000)).messages);
    assert.equal(received.length, 1);
    assert.ok(received[0].equals(message));
    assert.equal(calls, 2, "once for the header, once for the message");
    received.push(...buffer.add(message.subarray(30)).messages);
    assert.ok(received[1].equals(message));
    await settle();
});
