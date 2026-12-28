// Replies to GET, PUT and MONITOR requests, also those with an error.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
    tca, settle, until, tickUntil, connect, createContext,
    CA, CaServer, caMessage, caTimeDouble, PVA, PvaServer, pvaMessage, statusError, uint32, float64,
} = require("./support/epics-servers.cjs");

const ECA_NORMAL = 1, ECA_NORDACCESS = 368, ECA_TOLARGE = 72;
const { DBR_TIME_DOUBLE } = tca.Channel_DBR_TYPES;

test("CA: a read that the server refuses has no value", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    assert.equal((await channel.get(undefined, DBR_TIME_DOUBLE, 1)).value, 1.5);
    // the server sends zeros together with the error
    ca.onRequest = ({ command, type, id }, socket) => {
        if (command !== CA.READ_NOTIFY) return false;
        socket.write(caMessage(CA.READ_NOTIFY, { type, count: 1, cid: ECA_NORDACCESS, id, payload: caTimeDouble(0) }));
        return true;
    };
    assert.equal(await channel.get(undefined, DBR_TIME_DOUBLE, 1), undefined);
    assert.deepEqual(context.getReadWriteIos().getPendingIds(), []);
});

test("CA: a request that the server answers with an error message ends", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    ca.onRequest = ({ command, type, count, cid, id }, socket) => {
        if (![CA.READ_NOTIFY, CA.WRITE_NOTIFY, CA.EVENT_ADD].includes(command)) return false;
        const payload = Buffer.concat([caMessage(command, { type, count, cid, id }), Buffer.from("too large\0")]);
        socket.write(caMessage(CA.ERROR, { cid: channel.getChannelClientID(), id: ECA_TOLARGE, payload }));
        return true;
    };
    assert.equal(await channel.get(), undefined);
    assert.notEqual(await channel.put(3, undefined, true), ECA_NORMAL);
    const monitor = await channel.createMonitor();
    assert.equal(monitor.getStateStr(), "FAILED");
    assert.deepEqual(context.getReadWriteIos().getPendingIds(), []);
    assert.equal(channel.getStateStr(), "CREATED");
});

test("CA: a write that does not fit the channel sends nothing and leaves nothing behind", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    for (const waitNotify of [true, false]) {
        for (const value of ["abc", [1, 2, 3], [], undefined]) {
            assert.equal(await channel.put(value, undefined, waitNotify), undefined);
        }
    }
    assert.equal(await channel.get(undefined, tca.Channel_DBR_TYPES.NOT_AVAILABLE), undefined);
    assert.equal(await channel.get(undefined, tca.Channel_DBR_TYPES.DBR_CLASS_NAME), undefined);
    assert.deepEqual(context.getReadWriteIos().getPendingIds(), []);
    // a write without a reply
    assert.equal(typeof await channel.put(2.5), "number");
    await until("nothing is written", () => ca.requested(4).length === 1);
    assert.deepEqual([CA.WRITE_NOTIFY, CA.READ_NOTIFY].flatMap(command => ca.requested(command)), []);
});

test("CA: the reply to a read does not replace a newer value of the monitor", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    let values = 0;
    const monitor = await channel.createMonitor(undefined, () => { values++; });
    ca.onRequest = ({ command, type, id }, socket) => {
        if (command !== CA.READ_NOTIFY) return false;
        // both in one packet
        socket.write(Buffer.concat([
            caMessage(CA.READ_NOTIFY, { type, count: 1, cid: ECA_NORMAL, id, payload: caTimeDouble(2.5) }),
            caMessage(CA.EVENT_ADD, { type, count: 1, cid: ECA_NORMAL, id: monitor.getSubscriptionId(), payload: caTimeDouble(3.5) }),
        ]));
        return true;
    };
    assert.equal((await channel.get(undefined, DBR_TIME_DOUBLE, 1)).value, 2.5);
    assert.equal(values, 2);
    assert.equal(channel.getDbrData().value, 3.5);
});

test("CA: a value that cannot be decoded is not taken for a new one", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    let subscription;
    const send = (type, value) => {
        for (const socket of ca.tcp.connections) socket.write(caMessage(CA.EVENT_ADD, { type, count: 1, cid: ECA_NORMAL, id: subscription, payload: caTimeDouble(value) }));
    };
    ca.onRequest = ({ command, id }) => {
        if (command !== CA.EVENT_ADD) return false;
        subscription = id;
        send(38, 1);
        return true;
    };
    const values = [];
    const monitor = await channel.createMonitor(undefined, () => { values.push(channel.getDbrData().value); });
    assert.equal(monitor.getStateStr(), "SUBSCRIBED");
    send(DBR_TIME_DOUBLE, 2.5);
    await until("no value", () => values.length === 1);
    assert.deepEqual(values, [2.5]);
});

test("CA: a subscription that the server refused is not cancelled there", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    let refuse = true;
    ca.onRequest = ({ command, type, count, cid, id }, socket) => {
        if (command !== CA.EVENT_ADD || !refuse) return false;
        socket.write(caMessage(CA.ERROR, { cid: channel.getChannelClientID(), id: ECA_TOLARGE, payload: caMessage(command, { type, count, cid, id }) }));
        return true;
    };
    const refused = await channel.createMonitor();
    refuse = false;
    const accepted = await channel.createMonitor();
    // a CA server closes the connection when it does not know the subscription
    refused.destroyHard();
    accepted.destroyHard();
    await until("not cancelled", () => ca.requested(CA.EVENT_CANCEL).length === 1);
    await settle();
    assert.deepEqual(ca.requested(CA.EVENT_CANCEL).map(({ id }) => id), [accepted.getSubscriptionId()]);
});

test("all requests of one moment leave in one packet", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const names = Array.from({ length: 50 }, (_, i) => "PV" + i);
    const channels = [];
    for (const name of names) void context.createChannel(name, "ca").then(channel => channels.push(channel));
    await tickUntil(t, "not connected", () => channels.length === 50);
    let packets = 0;
    for (const socket of ca.tcp.connections) socket.on("data", () => { packets++; });
    const values = await Promise.all(channels.map(channel => channel.get(undefined, DBR_TIME_DOUBLE, 1)));
    assert.ok(values.every(({ value }) => value === 1.5));
    assert.ok(packets <= 2, packets + " packets");
});

test("CA: a monitor without valid data is reported as disconnected until the next value", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    let subscription;
    const send = (value, status) => {
        const [socket] = ca.tcp.connections;
        socket.write(caMessage(CA.EVENT_ADD, { type: DBR_TIME_DOUBLE, count: 1, cid: status, id: subscription, payload: caTimeDouble(value) }));
    };
    ca.onRequest = ({ command, id }) => {
        if (command !== CA.EVENT_ADD) return false;
        subscription = id;
        send(0, ECA_NORDACCESS);
        return true;
    };
    const events = [];
    channel.destroySoftCallback = () => { events.push("disconnected"); };
    const monitor = await channel.createMonitor(undefined, () => { events.push(channel.getDbrData().value); });
    assert.equal(monitor.getStateStr(), "SUBSCRIBED");
    send(2.5, ECA_NORMAL);
    send(0, ECA_NORDACCESS);
    send(3.5, ECA_NORMAL);
    await until("no events", () => events.length === 4);
    assert.deepEqual(events, ["disconnected", 2.5, "disconnected", 3.5]);
    assert.equal(channel.getStateStr(), "CREATED");
    assert.equal(ca.requested(CA.CREATE_CHAN).length, 1);
});

test("CA: a change of the access right is reported while the channel is connected", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const rights = [];
    const channel = await connect(t, context, "A", "ca");
    channel.accessRightCallback = () => { rights.push(channel.getAccessRight()); };
    const { READ_ONLY, READ_WRITE } = tca.Channel_ACCESS_RIGHTS;
    assert.equal(channel.getAccessRight(), READ_WRITE);
    const send = right => {
        for (const socket of ca.tcp.connections) socket.write(caMessage(CA.ACCESS_RIGHTS, { cid: channel.getChannelClientID(), id: right }));
    };
    for (const right of [READ_WRITE, READ_ONLY, READ_ONLY, READ_WRITE]) send(right);
    await until("no changes", () => rights.length >= 2);
    await settle();
    assert.deepEqual(rights, [READ_ONLY, READ_WRITE]);
});

test("CA: a monitor adapts to the type and size of the record after the IOC is restarted", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    const monitor = await channel.createMonitor(undefined, undefined, DBR_TIME_DOUBLE, 1);
    const last = () => ca.requested(CA.EVENT_ADD).at(-1);
    assert.deepEqual([last().type, last().count], [DBR_TIME_DOUBLE, 1]);
    for (const [type, count, expectedType, expectedCount] of [
        [0, 1, tca.Channel_DBR_TYPES.DBR_TIME_STRING, 1], [6, 4, DBR_TIME_DOUBLE, 0], [6, 8, DBR_TIME_DOUBLE, 0], [5, 1, tca.Channel_DBR_TYPES.DBR_TIME_LONG, 1],
    ]) {
        ca.onRequest = ({ command, cid }, socket) => {
            if (command !== CA.CREATE_CHAN) return false;
            ca.create(cid, socket, { type, count });
            return true;
        };
        const subscriptions = ca.requested(CA.EVENT_ADD).length;
        t.mock.timers.tick(6000);
        ca.tcp.drop();
        await tickUntil(t, "not subscribed again", () => ca.requested(CA.EVENT_ADD).length > subscriptions);
        assert.deepEqual([last().type, last().count], [expectedType, expectedCount]);
    }
    assert.equal(channel.getMonitors()[0], monitor);
});

test("CA: the size that is asked for depends on the version of the server that has the PV", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    // the reply to the search has another version, for example of a name server
    let version = 12;
    ca.onRequest = ({ command, cid }, socket) => {
        if (command === CA.VERSION) socket.write(caMessage(CA.VERSION, { count: version }));
        else if (command === CA.CREATE_CHAN) ca.create(cid, socket, { type: 6, count: 8 });
        else return false;
        return true;
    };
    const channel = await connect(t, context, "A", "ca");
    assert.equal(channel.getServerCaMinorVersion(), 12);
    await channel.createMonitor(undefined, undefined, DBR_TIME_DOUBLE, 8);
    await channel.createMonitor(undefined, undefined, DBR_TIME_DOUBLE, 3);
    const counts = () => ca.requested(CA.EVENT_ADD).slice(-2).map(({ count }) => count);
    assert.deepEqual(counts(), [8, 3]);
    for (const [nextVersion, expected] of [[13, [0, 3]], [12, [8, 3]]]) {
        version = nextVersion;
        const subscriptions = ca.requested(CA.EVENT_ADD).length;
        t.mock.timers.tick(6000);
        ca.tcp.drop();
        await tickUntil(t, "not subscribed again", () => ca.requested(CA.EVENT_ADD).length === subscriptions + 2);
        assert.deepEqual(counts(), expected);
    }
});

test("writes are refused while a server does not read the earlier ones", async t => {
    const ca = await new CaServer().start(), pva = await new PvaServer().start();
    const context = await createContext(t, { ca, pva });
    const channel = await connect(t, context, "A", "ca"), pvaChannel = await connect(t, context, "A", "pva");
    const count = 1000000;
    channel.setValueCount(count);
    for (const socket of ca.tcp.connections) {
        socket.removeAllListeners("data");
        socket.pause();
    }
    const values = Array(count).fill(1);
    let sent = 0;
    while (sent < 10 && await channel.put(values) !== undefined) sent++;
    assert.ok(sent >= 2 && sent < 10, sent + " writes");
    for (const socket of ca.tcp.connections) socket.resume();
    await until("the writes stay refused", () => !channel.getTcpTransport().isCongested());
    assert.notEqual(await channel.put(2), undefined);

    t.mock.method(pvaChannel.getTcpTransport(), "isCongested", () => true);
    assert.equal((await pvaChannel.putPva("value", [1], 1)).type, tca.PVA_STATUS_TYPE.ERROR);
    assert.equal(pva.requested(PVA.PUT).length, 0);
});

test("PVA: GET and PUT operations are released on the server", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    const released = () => pva.requested(PVA.DESTROY_REQUEST).map(({ sid, id }) => [sid, id]);
    const expected = [];
    const operation = async (request, command) => {
        const result = await request;
        expected.push([channel.getChannelServerID(), pva.requested(command).at(-1).id]);
        await until("not released", () => released().length === expected.length);
        assert.deepEqual(released(), expected);
        return result;
    };
    assert.deepEqual(await operation(channel.getPva(undefined, "value"), PVA.GET), { value: 1.5 });
    assert.equal((await operation(channel.putPva("value", [2]), PVA.PUT)).type, tca.PVA_STATUS_TYPE.OKOK);

    pva.onRequest = ({ command, id, subcommand }, socket) => {
        if (command !== PVA.PUT || subcommand !== 0) return false;
        socket.write(pvaMessage(PVA.PUT, Buffer.concat([uint32(id), Buffer.from([0]), statusError("not allowed")])));
        return true;
    };
    const refused = await operation(channel.putPva("value", [2]), PVA.PUT);
    assert.deepEqual([refused.type, refused.message], [tca.PVA_STATUS_TYPE.ERROR, "not allowed"]);

    // no reply
    pva.onRequest = ({ command, subcommand }) => command === PVA.GET && subcommand !== 8;
    const requests = pva.requested(PVA.GET).length;
    const waiting = channel.getPva(1);
    await until("no request", () => pva.requested(PVA.GET).length === requests + 2);
    t.mock.timers.tick(1100);
    assert.equal(await operation(waiting, PVA.GET), undefined);
    assert.deepEqual(context.getReadWriteIos().getPendingIds(), []);
});

test("PVA: a value is written with the type that the server sends for this operation", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    // the record was a double when the channel was connected
    pva.type = { value: "int" };
    assert.equal((await channel.putPva("value", [7])).type, tca.PVA_STATUS_TYPE.OKOK);
    const { payload } = pva.requested(PVA.PUT).at(-1);
    assert.equal(payload.subarray(9).toString("hex"), "0102" + "07000000");
});

test("PVA: the values of quick writes are sent in the order of the writes, and none after its time limit", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    const held = [];
    // the types arrive when the test wants it, and the writes are never finished
    pva.onRequest = (request, socket) => {
        if (request.command !== PVA.PUT) return false;
        if (request.subcommand === 8) held.push(() => pva.reply(request, socket));
        return true;
    };
    const values = () => pva.requested(PVA.PUT).filter(({ subcommand }) => subcommand === 0).map(({ payload }) => payload.readDoubleLE(11));
    const press = channel.putPva("value", [1], 1), release = channel.putPva("value", [0], 1);
    await until("no requests", () => held.length === 2);
    held[1]();
    await settle();
    assert.deepEqual(values(), []);
    held[0]();
    await until("nothing is written", () => values().length === 2);
    assert.deepEqual(values(), [1, 0]);
    t.mock.timers.tick(1100);
    for (const { type } of await Promise.all([press, release])) assert.equal(type, tca.PVA_STATUS_TYPE.ERROR);

    const late = channel.putPva("value", [5], 1, 0.5), next = channel.putPva("value", [6], 1);
    await until("no requests", () => held.length === 4);
    held[3]();
    await settle();
    t.mock.timers.tick(600);
    assert.equal((await late).type, tca.PVA_STATUS_TYPE.ERROR);
    await until("the next one waits for ever", () => values().length === 3);
    held[2]();
    await settle();
    assert.deepEqual(values(), [1, 0, 6]);
    t.mock.timers.tick(1100);
    await next;
});

test("PVA: a number that is not exact is not written to a 64-bit integer, also inside of a structure", async t => {
    const pva = await new PvaServer().start();
    pva.type = { value: "double", settings: { counter: "long" } };
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    const written = () => pva.requested(PVA.PUT).filter(({ subcommand }) => subcommand === 0).length;
    pva.type = { settings: { counter: "long" } };
    assert.equal((await channel.putPva("settings", [{ counter: 2 ** 53 }])).type, tca.PVA_STATUS_TYPE.ERROR);
    // the record was a double when the channel was connected
    pva.type = { value: "long" };
    assert.equal((await channel.putPva("value", [2 ** 53])).type, tca.PVA_STATUS_TYPE.ERROR);
    assert.equal(written(), 0);
    assert.equal((await channel.putPva("value", [2n ** 53n + 1n])).type, tca.PVA_STATUS_TYPE.OKOK);
    assert.equal((await channel.putPva("value", [-(2 ** 53) + 1])).type, tca.PVA_STATUS_TYPE.OKOK);
    assert.equal(written(), 2);
});

test("PVA: after a reconnect the type is new, and a field monitor asks for the same field", async t => {
    const pva = await new PvaServer().start();
    pva.type = { value: "double", alarm: { severity: "int" } };
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    await channel.createMonitorPva(undefined, "value");
    const requests = () => pva.requested(PVA.MONITOR).filter(({ subcommand }) => subcommand === 8).map(({ payload }) => payload.toString("hex", 9));
    assert.equal(requests().length, 1);
    pva.type = { value: "double", units: "string" };
    pva.tcp.drop();
    await tickUntil(t, "not subscribed again", () => requests().length === 2);
    assert.equal(requests()[1], requests()[0]);
    assert.deepEqual(Object.keys(channel.getPvaType().fields), ["value", "units"]);

    // the IOC does not have this field any more
    pva.type = { reading: "double" };
    pva.tcp.drop();
    await tickUntil(t, "not connected again", () => channel.getPvaType()?.fields.reading !== undefined);
    await settle();
    assert.equal(requests().length, 2);
    pva.type = { value: "double" };
    pva.tcp.drop();
    await tickUntil(t, "not subscribed again", () => requests().length === 3, 10);
    await until("no value", () => channel.getMonitors()[0].getStateStr() === "SUBSCRIBED");
});

test("PVA: the type is not kept when the server closes the channel right after it has sent the type", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    pva.onRequest = (request, socket) => {
        if (request.command !== PVA.GET_FIELD || pva.requested(PVA.GET_FIELD).length > 1) return false;
        const serverID = pva.nextServerID - 1;
        const clientID = context.getChannel("A", "pva").getChannelClientID();
        socket.cork();
        pva.reply(request, socket);
        socket.write(pvaMessage(PVA.DESTROY_CHANNEL, Buffer.concat([uint32(serverID), uint32(clientID)])));
        socket.uncork();
        // the PV returns with another type
        pva.type = { value: "int" };
        return true;
    };
    const creating = context.createChannel("A", "pva");
    await tickUntil(t, "no request for the type", () => pva.requested(PVA.GET_FIELD).length === 1);
    await until("not closed", () => context.getChannel("A", "pva").getStateStr() === "SEARCHING");
    t.mock.timers.tick(9500);
    await tickUntil(t, "not connected again", () => context.getChannel("A", "pva").getStateStr() === "CREATED");
    const channel = await creating;
    assert.equal(channel.getPvaType().fields.value.typeIndex, "0x22");
});

test("PVA: a subscription that the server refuses leaves nothing behind", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    // a server may close the connection for all channels when it is asked for an unknown field
    assert.equal(await channel.createMonitorPva(undefined, "nothing.of.this"), undefined);
    assert.equal(await channel.createMonitorPva(undefined, "toString"), undefined);
    // a server waits for the acknowledgments of a pipeline before it sends a value
    assert.equal(await channel.createMonitorPva(undefined, "record[pipeline=true,queueSize=4]field(value)"), undefined);
    assert.equal(pva.requested(PVA.MONITOR).length, 0);
    (await channel.createMonitorPva(undefined, "record[pipeline=false,queueSize=4]field(value)")).destroyHard();

    pva.onRequest = ({ command, id }, socket) => {
        if (command !== PVA.MONITOR) return false;
        socket.write(pvaMessage(PVA.MONITOR, Buffer.concat([uint32(id), Buffer.from([8]), statusError("no")])));
        return true;
    };
    assert.equal(await channel.createMonitorPva(undefined, "value"), undefined);
    assert.equal(channel.getMonitors().length, 0);
    assert.equal(channel.getTcpTransport().getMonitor(pva.requested(PVA.MONITOR).at(-1).id), undefined);
});

test("PVA: a monitor can be closed while it waits for its first value", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    pva.onRequest = ({ command }) => command === PVA.MONITOR;
    let monitor;
    const creating = channel.createMonitorPva(undefined, "value", undefined, created => { monitor = created; });
    monitor.destroyHard();
    assert.equal(await creating, undefined);
    assert.equal(channel.getMonitors().length, 0);
    await until("not cancelled", () => pva.requested(PVA.DESTROY_REQUEST).length === 1);
});

test("a subscription that the server refuses after a restart is requested again", async t => {
    const ca = await new CaServer().start(), pva = await new PvaServer().start();
    const context = await createContext(t, { ca, pva });
    const channels = [await connect(t, context, "A", "ca"), await connect(t, context, "A", "pva")];
    const monitors = [await channels[0].createMonitor(), await channels[1].createMonitorPva()];
    const states = () => monitors.map(monitor => monitor.getStateStr());
    assert.deepEqual(states(), ["SUBSCRIBED", "SUBSCRIBED"]);
    let refusals = 0;
    ca.onRequest = ({ command, type, count, cid, id }, socket) => {
        if (command !== CA.EVENT_ADD) return false;
        refusals++;
        socket.write(caMessage(CA.ERROR, { cid: channels[0].getChannelClientID(), id: ECA_TOLARGE, payload: caMessage(command, { type, count, cid, id }) }));
        return true;
    };
    pva.onRequest = ({ command, id }, socket) => {
        if (command !== PVA.MONITOR) return false;
        refusals++;
        socket.write(pvaMessage(PVA.MONITOR, Buffer.concat([uint32(id), Buffer.from([8]), statusError("starting")])));
        return true;
    };
    ca.tcp.drop();
    pva.tcp.drop();
    await tickUntil(t, "not refused", () => refusals === 2);
    await settle();
    assert.deepEqual(states(), ["FAILED", "FAILED"]);
    ca.onRequest = pva.onRequest = () => false;
    await tickUntil(t, "not subscribed again", () => states().every(state => state === "SUBSCRIBED"), 11);
    for (const channel of channels) assert.equal(channel.getStateStr(), "CREATED");
});

test("PVA: a subscription that is interrupted by a lost connection is resumed", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    pva.onRequest = ({ command }, socket) => {
        if (command !== PVA.MONITOR) return false;
        socket.destroy();
        return true;
    };
    const values = [];
    const monitor = await channel.createMonitorPva(undefined, "value", monitor => { values.push(monitor.getPvaData().value); });
    assert.ok(monitor);
    pva.onRequest = () => false;
    await tickUntil(t, "no value", () => values.length === 1);
    pva.update = Buffer.concat([Buffer.from([1, 2]), float64(9), Buffer.from([0])]);
    monitor.destroyHard();
    await until("not cancelled", () => pva.requested(PVA.DESTROY_REQUEST).length === 1);
    assert.equal(channel.getMonitors().length, 0);
});

test("all monitors of a closed channel are destroyed", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    pva.onRequest = ({ command }) => command === PVA.MONITOR;
    const pending = Promise.all([1, 2, 3, 4].map(() => channel.createMonitorPva()));
    await channel.destroyHard();
    assert.deepEqual(await pending, [undefined, undefined, undefined, undefined]);
    assert.equal(channel.getMonitors().length, 0);
});

test("CA: a large array that is written just before the channel is closed still arrives", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const count = 500000;
    const channel = await connect(t, context, "A", "ca");
    channel.setValueCount(count);
    let received = 0, closed = false;
    for (const socket of ca.tcp.connections) {
        socket.removeAllListeners("data");
        socket.on("data", data => { received += data.length; });
        socket.on("close", () => { closed = true; });
    }
    assert.notEqual(await channel.put(Array(count).fill(1)), undefined);
    await channel.destroyHard();
    assert.deepEqual(Object.keys(context.getTcpTransports().getTcpTransports()), []);
    await until("the connection is not closed", () => closed);
    // two headers, the first one is an extended header, and the values
    assert.equal(received, 24 + count * 8 + 16);
});
