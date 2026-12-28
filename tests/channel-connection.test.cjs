// Life of a CA or PVA channel against small servers on loopback: search, connect, lose, search again.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createSocket, Socket: UdpSocket } = require("node:dgram");
const { Socket } = require("node:net");
const os = require("node:os");
const {
    tca, settle, tickSeconds, tickUntil, connect, createContext, until,
    CA, CaServer, caMessage, caTimeDouble, PVA, PvaServer, pvaMessage, pvaString, statusOk, statusError, uint16, uint32,
} = require("./support/epics-servers.cjs");

const states = channels => channels.map(channel => channel.getStateStr());
const servers = [["ca", CaServer, CA.CREATE_CHAN], ["pva", PvaServer, PVA.CREATE_CHANNEL]];

for (const [protocol, Server, CREATE] of servers) {
    test(`${protocol}: a refused TCP connection sends all waiting channels back to the search`, async t => {
        const server = await new Server().start();
        const context = await createContext(t, { [protocol]: server });
        await server.tcp.refuse();
        const names = ["A", "B", "C"];
        const creating = Promise.all(names.map(name => context.createChannel(name, protocol)));
        await tickUntil(t, "no search", () => server.searches.length >= 9, 60);
        await until("a channel is stuck", () => names.every(name => context.getChannel(name, protocol)?.getStateStr() === "SEARCHING"));
        await server.tcp.listen();
        await tickUntil(t, "not connected", () => names.every(name => context.getChannel(name, protocol)?.getStateStr() === "CREATED"), 12);
        assert.deepEqual(states(await creating), ["CREATED", "CREATED", "CREATED"]);
        assert.equal(server.tcp.accepted, 1);
    });

    test(`${protocol}: a server that closes each connection is asked less and less often, without more waiting calls`, async t => {
        const server = await new Server().start();
        const context = await createContext(t, { [protocol]: server });
        const channel = await connect(t, context, "A", protocol);
        let losses = 0;
        channel.destroySoftCallback = () => { losses++; };
        t.mock.timers.tick(6000);
        const createChannel = t.mock.method(context, "createChannel");
        server.onConnection = socket => { socket.destroy(); return true; };
        const before = server.tcp.accepted;
        server.tcp.drop();
        await tickSeconds(t, 20, undefined, 500);
        const attempts = server.tcp.accepted - before;
        assert.ok(attempts >= 4 && attempts <= 8, attempts + " connections in 20 s");
        assert.equal(createChannel.mock.callCount(), 0);
        assert.equal(losses, 1, "only the loss of the working connection is reported");
        server.onConnection = () => false;
        await tickUntil(t, "not connected again", () => channel.getStateStr() === "CREATED", 25, 500);
    });

    test(`${protocol}: a channel that is closed while the connection is made does not keep the connection`, async t => {
        const server = await new Server().start();
        const context = await createContext(t, { [protocol]: server });
        // a connection that is never answered
        const connecting = t.mock.method(Socket.prototype, "connect", function () { return this; });
        const creating = Promise.all(["A", "B"].map(name => context.createChannel(name, protocol)));
        await tickUntil(t, "no connection", () => connecting.mock.callCount() > 0);
        const transports = context.getTcpTransports().getTcpTransports();
        await context.getChannel("A", protocol).destroyHard();
        assert.equal(Object.keys(transports).length, 1, "the other channel still waits for the connection");
        await context.getChannel("B", protocol).destroyHard();
        assert.deepEqual(await creating, [undefined, undefined]);
        assert.deepEqual(Object.keys(transports), []);
    });

    test(`${protocol}: a channel that is closed before the server has created it is deleted on the server`, async t => {
        const server = await new Server().start();
        const context = await createContext(t, { [protocol]: server });
        await connect(t, context, "A", protocol);
        let reply;
        server.onRequest = (request, socket) => {
            if (request.command !== CREATE) return false;
            reply = () => server.reply(request, socket);
            return true;
        };
        const creating = context.createChannel("B", protocol);
        await tickUntil(t, "no create request", () => reply !== undefined);
        await context.getChannel("B", protocol).destroyHard();
        assert.equal(await creating, undefined);
        const DELETE = protocol === "ca" ? CA.CLEAR_CHANNEL : PVA.DESTROY_CHANNEL;
        assert.equal(server.requested(DELETE).length, 0, "the server ID is not known yet");
        const serverID = server.nextServerID;
        reply();
        await until("the channel stays on the server", () => server.requested(DELETE).length === 1);
        const [request] = server.requested(DELETE);
        assert.equal(protocol === "ca" ? request.cid : request.sid, serverID);
        assert.equal(context.getChannel("A", protocol).getStateStr(), "CREATED");
    });

    test(`${protocol}: a channel that is closed during a reconnect does not use its old server ID`, async t => {
        const server = await new Server().start();
        const context = await createContext(t, { [protocol]: server });
        const channel = await connect(t, context, "A", protocol);
        await connect(t, context, "B", protocol);
        server.onRequest = ({ command, cid, name, text }) => command === CREATE && (name ?? text) === "A";
        t.mock.timers.tick(6000);
        server.requests.length = 0;
        server.tcp.drop();
        await tickUntil(t, "no create request", () => server.requested(CREATE).length === 2);
        await until("B is not connected", () => context.getChannel("B", protocol).getStateStr() === "CREATED");
        await channel.destroyHard();
        await settle();
        assert.equal(server.requested(protocol === "ca" ? CA.CLEAR_CHANNEL : PVA.DESTROY_CHANNEL).length, 0);
        assert.equal(server.requested(protocol === "ca" ? CA.EVENT_CANCEL : PVA.DESTROY_REQUEST).length, 0);
    });

    test(`${protocol}: a refused channel is searched again after 10 s`, async t => {
        const server = await new Server().start();
        const context = await createContext(t, { [protocol]: server });
        let refuse = true;
        server.onRequest = ({ command, cid }, socket) => {
            if (command !== CREATE || !refuse) return false;
            socket.write(protocol === "ca" ? caMessage(CA.CREATE_CH_FAIL, { cid }) :
                pvaMessage(PVA.CREATE_CHANNEL, Buffer.concat([uint32(cid), uint32(0), statusError("not now")])));
            return true;
        };
        const creating = context.createChannel("A", protocol);
        await tickUntil(t, "no create request", () => server.requested(CREATE).length === 1);
        await until("not refused", () => context.getChannel("A", protocol).getStateStr() === "SEARCHING");
        const searches = server.searches.length;
        // an IOC that is started must not shorten this pause
        context.beaconAnomalyCallback();
        t.mock.timers.tick(9500);
        await settle();
        assert.equal(server.searches.length, searches);
        refuse = false;
        await tickUntil(t, "not searched again", () => context.getChannel("A", protocol).getStateStr() === "CREATED");
        assert.equal((await creating).getStateStr(), "CREATED");
    });

    test(`${protocol}: a creation timeout ends only the call that has it, a later loss is not limited by it`, async t => {
        const server = await new Server().start();
        server.answerSearch = false;
        const context = await createContext(t, { [protocol]: server });
        const patient = context.createChannel("A", protocol);
        const hurried = context.createChannel("A", protocol, 1);
        const alone = context.createChannel("B", protocol, 1);
        t.mock.timers.tick(1100);
        assert.equal(await hurried, undefined);
        assert.equal(await alone, undefined);
        assert.equal(context.getChannel("B", protocol), undefined);
        server.answerSearch = true;
        await tickUntil(t, "not connected", () => context.getChannel("A", protocol).getStateStr() === "CREATED", 10);
        const channel = await patient;

        const timed = context.createChannel("C", protocol, 1);
        await tickUntil(t, "not connected", () => context.getChannel("C", protocol).getStateStr() === "CREATED");
        const timedChannel = await timed;
        server.answerSearch = false;
        server.tcp.drop();
        await until("not lost", () => timedChannel.getStateStr() !== "CREATED");
        t.mock.timers.tick(20000);
        server.answerSearch = true;
        await tickUntil(t, "not connected again", () => states([channel, timedChannel]).join() === "CREATED,CREATED", 40);
    });
}

test("destroyHard() can be given to a timer without its object", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    const monitor = await channel.createMonitor();
    for (const { destroyHard } of [monitor, channel, context]) destroyHard();
    assert.deepEqual([channel.getMonitors().length, context.getState()], [0, tca.Context_STATES.DESTROYED]);
});

test("a CA and a PVA channel with the same name are independent", async t => {
    const ca = await new CaServer().start();
    const pva = await new PvaServer().start();
    pva.answerSearch = false;
    const context = await createContext(t, { ca, pva });
    const creating = context.createChannel("X", "pva");
    const caChannel = await connect(t, context, "X", "ca");
    assert.equal(caChannel.getProtocol(), "ca");
    pva.answerSearch = true;
    await tickUntil(t, "not connected", () => context.getChannel("X", "pva").getStateStr() === "CREATED");
    const pvaChannel = await creating;
    assert.equal(pvaChannel.getProtocol(), "pva");

    let finishPut;
    pva.onRequest = (request, socket) => {
        if (request.command !== PVA.PUT || request.subcommand !== 0) return false;
        finishPut = () => pva.reply(request, socket);
        return true;
    };
    const put = pvaChannel.putPva("value", [3]);
    await until("no put", () => finishPut !== undefined);
    await caChannel.destroyHard();
    assert.equal(context.getChannel("X", "ca"), undefined);
    assert.equal(context.getChannel("X", "pva"), pvaChannel);
    finishPut();
    assert.equal((await put).type, tca.PVA_STATUS_TYPE.OKOK);
});

test("any text can be a PV name, also a number or a property of Object", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const first = await connect(t, context, "A", "ca");
    for (const name of [String(first.getChannelClientID()), "constructor"]) {
        const channel = await connect(t, context, name, "ca");
        assert.notEqual(channel, first);
        assert.equal(channel.getName(), name);
    }
});

test("CA: a channel that the server deletes is reported as lost and connected again with its monitor", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    const other = await connect(t, context, "B", "ca");
    const values = [];
    await channel.createMonitor(undefined, monitor => { values.push(monitor.getChannel().getDbrData().value); });
    const events = [];
    channel.destroySoftCallback = () => { events.push("A"); };
    other.destroySoftCallback = () => { events.push("B"); };
    const [socket] = ca.tcp.connections;
    socket.write(caMessage(CA.SERVER_DISCONN, { cid: channel.getChannelClientID() }));
    await until("not lost", () => events.length > 0);
    assert.deepEqual(events, ["A"]);
    assert.equal(other.getStateStr(), "CREATED");
    ca.value = 2.5;
    t.mock.timers.tick(9500);
    await tickUntil(t, "no value after the reconnect", () => values.length === 2);
    assert.deepEqual(values, [1.5, 2.5]);
    assert.equal(ca.requested(CA.CLEAR_CHANNEL).length, 0, "the server does not know the old ID any more");
    assert.equal(ca.tcp.accepted, 1);
});

test("PVA: a server that does not reply to the creation of one channel is asked again, the others stay connected", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const other = await connect(t, context, "A", "pva");
    let losses = 0;
    other.destroySoftCallback = () => { losses++; };
    const ignored = [];
    pva.onRequest = ({ command, cid }, socket) => {
        if (command === PVA.ECHO) socket.write(pvaMessage(PVA.ECHO, Buffer.from([0])));
        else if (command === PVA.CREATE_CHANNEL && ignored.length === 0) ignored.push([cid, socket]);
        else return false;
        return true;
    };
    const creating = context.createChannel("B", "pva");
    await tickUntil(t, "no request for the channel", () => ignored.length === 1);
    await tickSeconds(t, 58, undefined, 1000);
    const channel = context.getChannel("B", "pva");
    assert.equal(channel.getStateStr(), "RESOLVED");
    await tickSeconds(t, 30, () => channel.getStateStr() === "CREATED", 1000);
    assert.equal(await creating, channel);
    assert.equal(pva.requested(PVA.CREATE_CHANNEL).length, 3);

    // the late reply to the first request: this channel is not used, it is deleted
    const [[cid, socket]] = ignored;
    socket.write(pvaMessage(PVA.CREATE_CHANNEL, Buffer.concat([uint32(cid), uint32(77), statusOk])));
    await until("the late channel stays on the server", () => pva.requested(PVA.DESTROY_CHANNEL).length === 1);
    assert.equal(pva.requested(PVA.DESTROY_CHANNEL)[0].sid, 77);
    assert.deepEqual([channel.getStateStr(), losses, pva.tcp.accepted], ["CREATED", 0, 1]);
});

test("PVA: a channel that the server ends is reported as lost and connected again", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    const other = await connect(t, context, "B", "pva");
    const values = [];
    await channel.createMonitorPva(undefined, "value", monitor => { values.push(monitor.getPvaData().value); });
    let losses = 0;
    channel.destroySoftCallback = () => { losses++; };
    const [socket] = pva.tcp.connections;
    const serverID = channel.getChannelServerID();

    // the server ID of another channel: this is not for us
    socket.write(pvaMessage(PVA.DESTROY_CHANNEL, Buffer.concat([uint32(1), uint32(channel.getChannelClientID())])));
    await settle();
    assert.equal(losses, 0);
    socket.write(pvaMessage(PVA.DESTROY_CHANNEL, Buffer.concat([uint32(serverID), uint32(channel.getChannelClientID())])));
    await until("not lost", () => losses === 1);
    assert.equal(other.getStateStr(), "CREATED");
    assert.equal(pva.requested(PVA.DESTROY_CHANNEL).length, 0);
    t.mock.timers.tick(9500);
    await tickUntil(t, "no value after the reconnect", () => values.length === 2);
});

for (const [protocol, Server] of servers) {
    test(`${protocol}: a monitor is resumed also when the channel is lost right after the first value`, async t => {
        const server = await new Server().start();
        const context = await createContext(t, { [protocol]: server });
        const channel = await connect(t, context, "A", protocol);
        const isPva = protocol === "pva";
        let lose = true;
        server.onRequest = (request, socket) => {
            if (!lose || request.command !== (isPva ? PVA.MONITOR : CA.EVENT_ADD) || (isPva && request.subcommand === 8)) return false;
            lose = false;
            const cid = channel.getChannelClientID();
            socket.write(Buffer.concat(isPva ? [
                pvaMessage(PVA.MONITOR, Buffer.concat([uint32(request.id), Buffer.from([0]), server.update])),
                pvaMessage(PVA.DESTROY_CHANNEL, Buffer.concat([uint32(channel.getChannelServerID()), uint32(cid)])),
            ] : [
                caMessage(CA.EVENT_ADD, { type: request.type, count: 1, cid: 1, id: request.id, payload: caTimeDouble(1.5) }),
                caMessage(CA.SERVER_DISCONN, { cid }),
            ]));
            return true;
        };
        let values = 0;
        const listener = () => { values++; };
        const monitor = isPva ? await channel.createMonitorPva(undefined, "value", listener) : await channel.createMonitor(undefined, listener);
        assert.equal(monitor.getStateStr(), "FAILED");
        assert.equal(values, 1);
        t.mock.timers.tick(9500);
        await tickUntil(t, "no value after the reconnect", () => values === 2);
    });
}

test("PVA: the connection can be lost at every step, afterwards each PV is subscribed once", async t => {
    const pva = await new PvaServer().start();
    const context = await createContext(t, { pva });
    const names = ["A", "B"];
    const channels = [];
    for (const name of names) {
        channels.push(await connect(t, context, name, "pva"));
        assert.ok(await channels.at(-1).createMonitorPva(undefined, "value"));
    }
    for (const [command, subcommand] of [
        [PVA.VALIDATION], [PVA.CREATE_CHANNEL], [PVA.GET_FIELD], [PVA.MONITOR, 0x08], [PVA.MONITOR, 0x44],
        [PVA.GET, 0x08], [PVA.GET, 0x40], [PVA.PUT, 0x08], [PVA.PUT, 0x00],
    ]) {
        const step = "command " + command + " " + subcommand;
        let lost = false;
        const subscriptions = [];
        pva.onRequest = (request, socket) => {
            if (!lost && request.command === command && (subcommand === undefined || request.subcommand === subcommand)) {
                lost = true;
                socket.destroy();
                return true;
            }
            if (request.command === PVA.MONITOR && request.subcommand === 0x44) subscriptions.push(socket);
            return false;
        };
        t.mock.timers.tick(6000);
        const isOperation = command === PVA.GET || command === PVA.PUT;
        const operations = isOperation ? channels.flatMap(channel => [channel.getPva(), channel.putPva("value", [2])]) : [];
        if (!isOperation) pva.tcp.drop();
        // the client notices the loss later than the server
        const isReady = () => lost && pva.tcp.connections.size === 1 && channels.every(channel => channel.getStateStr() === "CREATED" && channel.getMonitors()[0].getStateStr() === "SUBSCRIBED");
        await tickUntil(t, "not subscribed again after " + step, isReady);
        await Promise.all(operations);
        assert.deepEqual(channels.map(channel => channel.getMonitors().length), [1, 1], step);
        assert.equal(pva.tcp.connections.size, 1, step);
        assert.equal(subscriptions.filter(socket => pva.tcp.connections.has(socket)).length, 2, step);
        assert.deepEqual(context.getReadWriteIos().getPendingIds(), [], step);
    }
});

test("CA: the connection can be lost at every step, afterwards each PV is subscribed once", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channels = [];
    for (const name of ["A", "B"]) {
        channels.push(await connect(t, context, name, "ca"));
        assert.ok(await channels.at(-1).createMonitor());
    }
    for (const step of ["VERSION", "CREATE_CHAN", "EVENT_ADD", "READ_NOTIFY", "WRITE_NOTIFY"]) {
        let lost = false;
        const subscriptions = [];
        ca.onRequest = (request, socket) => {
            if (!lost && request.command === CA[step]) {
                lost = true;
                socket.destroy();
                return true;
            }
            if (request.command === CA.EVENT_ADD) subscriptions.push(socket);
            return false;
        };
        t.mock.timers.tick(6000);
        const isOperation = step === "READ_NOTIFY" || step === "WRITE_NOTIFY";
        const operations = isOperation ? channels.flatMap(channel => [channel.get(), channel.put(2, undefined, true)]) : [];
        if (!isOperation) ca.tcp.drop();
        // the client notices the loss later than the server
        const isReady = () => lost && ca.tcp.connections.size === 1 && channels.every(channel => channel.getStateStr() === "CREATED" && channel.getMonitors()[0].getStateStr() === "SUBSCRIBED");
        await tickUntil(t, "not subscribed again after " + step, isReady);
        await Promise.all(operations);
        assert.deepEqual(channels.map(channel => channel.getMonitors().length), [1, 1], step);
        assert.equal(ca.tcp.connections.size, 1, step);
        assert.equal(subscriptions.filter(socket => ca.tcp.connections.has(socket)).length, 2, step);
        assert.deepEqual(context.getReadWriteIos().getPendingIds(), [], step);
    }
});

test("PVA: channels are created after the client is authenticated, and closed with the server ID first", async t => {
    const pva = await new PvaServer().start();
    let validate;
    pva.onRequest = (request, socket) => {
        if (request.command !== PVA.VALIDATION) return false;
        validate = () => pva.reply(request, socket);
        return true;
    };
    const context = await createContext(t, { pva });
    const names = ["A", "B", "C"];
    const creating = Promise.all(names.map(name => context.createChannel(name, "pva")));
    await tickUntil(t, "no handshake", () => validate !== undefined);
    await settle();
    assert.deepEqual(pva.requests.map(request => request.command), [PVA.VALIDATION]);
    validate();
    const channels = await creating;
    assert.deepEqual(states(channels), ["CREATED", "CREATED", "CREATED"]);

    const serverID = channels[1].getChannelServerID();
    await channels[1].destroyHard();
    await until("not closed", () => pva.requested(PVA.DESTROY_CHANNEL).length === 1);
    const { payload } = pva.requested(PVA.DESTROY_CHANNEL)[0];
    assert.deepEqual([payload.readUInt32LE(0), payload.readUInt32LE(4)], [serverID, channels[1].getChannelClientID()]);
    await settle();
    assert.deepEqual(states(channels), ["CREATED", "DESTROYED", "CREATED"]);
});

for (const [methods, method, credentials] of [
    [["anonymous", "ca"], "ca", 0xfd], [["anonymous"], "anonymous", 0xff], [["x509"], "anonymous", 0xff], [[], "anonymous", 0xff],
]) {
    test("PVA: a server that offers the authentication methods [" + methods + "] gets " + method, async t => {
        const pva = await new PvaServer().start();
        pva.greet = socket => socket.write(pvaMessage(PVA.VALIDATION, Buffer.concat([
            uint32(65536), uint16(32767), Buffer.from([methods.length]), ...methods.map(pvaString),
        ])));
        const context = await createContext(t, { pva });
        await connect(t, context, "A", "pva");
        const [{ payload }] = pva.requested(PVA.VALIDATION);
        assert.equal(payload.toString("utf8", 9, 9 + payload[8]), method);
        assert.equal(payload[9 + payload[8]], credentials);
        assert.equal(payload.length === 10 + payload[8], method === "anonymous", "user and host are sent only with ca");
    });
}

test("PVA: channels are also created when the server does not accept the user name", async t => {
    const pva = await new PvaServer().start();
    pva.onRequest = ({ command }, socket) => {
        if (command !== PVA.VALIDATION) return false;
        socket.write(pvaMessage(PVA.VALIDATED, statusError("who are you?")));
        return true;
    };
    const context = await createContext(t, { pva });
    assert.equal((await connect(t, context, "A", "pva")).getStateStr(), "CREATED");
});

test("a user that the system does not know is called nobody, and each name ends with 0", async t => {
    const ca = await new CaServer().start();
    const pva = await new PvaServer().start();
    // 8 bytes, but only 7 characters
    t.mock.method(os, "hostname", () => "k\u00fcche1.");
    t.mock.method(os, "userInfo", () => { throw new Error("ENOENT: no such user"); });
    let names;
    ca.onConnection = socket => {
        socket.on("data", data => {
            names ??= [...[16, 16 + 16 + 8]].map(offset => data.subarray(offset + 16, offset + 16 + data.readUInt16BE(offset + 2)));
        });
        return false;
    };
    const context = await createContext(t, { ca, pva });
    await connect(t, context, "A", "ca");
    await connect(t, context, "A", "pva");
    assert.equal(names[0].toString(), "nobody\0\0");
    assert.equal(names[1].toString(), "k\u00fcche1.".padEnd(names[1].length - 1, "\0"));
    assert.equal(names[1].length % 8, 0);
    assert.equal(names[1].at(-1), 0);
    assert.ok(pva.requested(PVA.VALIDATION)[0].payload.includes("nobody"));
});

test("CA: an old server that does not reply to the version message is used and checked like the others", async t => {
    const ca = await new CaServer().start();
    ca.searchReply = id => caMessage(CA.SEARCH, { type: ca.tcp.port, cid: 0xffffffff, id, payload: Buffer.from([0, 11, 0, 0, 0, 0, 0, 0]) });
    ca.onRequest = ({ command }) => command === CA.VERSION;
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    assert.equal(channel.getServerCaMinorVersion(), 11);
    channel.getTcpTransport().checkServerIsAlive();
    await until("not asked", () => ca.requested(CA.ECHO).length === 1);
    await settle();
    t.mock.timers.tick(5100);
    await settle();
    assert.equal(channel.getStateStr(), "CREATED");
});

test("CA: a damaged stream closes the connection, the channel is connected again", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    let losses = 0;
    channel.destroySoftCallback = () => { losses++; };
    const tooLong = Buffer.concat([caMessage(CA.READ_NOTIFY), Buffer.alloc(8)]);
    tooLong.writeUInt16BE(0xffff, 2);
    tooLong.writeUInt32BE(3e9, 16);
    for (const [index, data] of [caMessage(99), tooLong].entries()) {
        t.mock.timers.tick(6000);
        for (const socket of ca.tcp.connections) socket.write(data);
        await until("still connected", () => losses === index + 1);
        await tickUntil(t, "not connected again", () => channel.getStateStr() === "CREATED");
    }
});

test("PVA: a connection that is lost while the type is requested does not count as connected", async t => {
    const pva = await new PvaServer().start();
    pva.onRequest = ({ command }, socket) => {
        if (command !== PVA.GET_FIELD || pva.requested(PVA.GET_FIELD).length > 1) return false;
        socket.destroy();
        return true;
    };
    const context = await createContext(t, { pva });
    const channel = await connect(t, context, "A", "pva");
    assert.equal(channel.getStateStr(), "CREATED");
    assert.ok(channel.getPvaType());
    assert.equal(pva.requested(PVA.GET_FIELD).length, 2);

    pva.onRequest = ({ command }) => command === PVA.GET_FIELD;
    const closed = context.createChannel("C", "pva");
    await tickUntil(t, "no request for the type", () => pva.requested(PVA.GET_FIELD).length === 3);
    await context.getChannel("C", "pva").destroyHard();
    assert.equal(await closed, undefined);

    // a server that does not tell the type at all
    const creating = context.createChannel("B", "pva");
    await tickUntil(t, "no request for the type", () => pva.requested(PVA.GET_FIELD).length === 4);
    t.mock.timers.tick(10100);
    const untyped = await creating;
    assert.deepEqual([untyped.getStateStr(), untyped.getPvaType()], ["CREATED", undefined]);
    assert.ok(await untyped.createMonitorPva(undefined, "value"));
});

test("CA and PVA work also when another program uses the port of the PVA beacons", async t => {
    const other = createSocket("udp4");
    t.after(() => other.close());
    await new Promise(resolve => other.bind(0, resolve));
    const ca = await new CaServer().start();
    const pva = await new PvaServer().start();
    const context = await createContext(t, { ca, pva, env: { EPICS_PVA_BROADCAST_PORT: String(other.address().port) } });
    assert.equal(context.getUdpTransport().getPvaBeaconPort(), -1);
    assert.equal((await connect(t, context, "A", "ca")).getStateStr(), "CREATED");
    assert.equal((await connect(t, context, "A", "pva")).getStateStr(), "CREATED");
});

test("a context without a search socket is not ready, and creates no channel", async t => {
    const initialize = t.mock.method(tca.Context.prototype, "initialize");
    const bind = UdpSocket.prototype.bind;
    t.mock.method(UdpSocket.prototype, "bind", function (...args) {
        // only the search socket is bound without a port
        if (args[0] !== undefined) return bind.apply(this, args);
        process.nextTick(() => this.emit("error", new Error("no socket")));
        return this;
    });
    await assert.rejects(createContext(t), /no socket/);
    const context = initialize.mock.calls[0].this;
    assert.equal(tca.Context_STATES[context.getState()], "DESTROYED");
    assert.deepEqual([...context.getIntervals().getNames(), ...context.getUdpTransport().getIntervals().getNames()], []);
    assert.equal(await context.createChannel("A", "ca"), undefined);

    // closing the program while the sockets are being opened is not an error
    t.mock.method(UdpSocket.prototype, "bind", function () { return this; });
    const quitting = new tca.Context({ EPICS_CA_AUTO_ADDR_LIST: "NO", EPICS_PVA_AUTO_ADDR_LIST: "NO", EPICS_PVA_BROADCAST_PORT: String(context.getEnv("EPICS_PVA_BROADCAST_PORT")) });
    quitting.caRepeaterLauncher.start = async () => {};
    const starting = quitting.initialize();
    quitting.destroyHard();
    await starting;
    assert.equal(tca.Context_STATES[quitting.getState()], "DESTROYED");
});
