// A server that does not send anything any more is disconnected, an idle one is not
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { settle, until, tickSeconds, connect, createContext, CA, CaServer, PVA, PvaServer } = require("./support/epics-servers.cjs");

/** Connect a channel, and record when the server gets echo messages and when the channel is lost, in second. */
async function watch(t, protocol, env, { silent = true } = {}) {
    const server = await new { ca: CaServer, pva: PvaServer }[protocol]().start();
    const context = await createContext(t, { [protocol]: server, env });
    const channel = await connect(t, context, "A", protocol);
    await settle();
    const echoes = [];
    let lost;
    let now = 0;
    channel.destroySoftCallback = () => { lost ??= now; };
    server.onRequest = ({ command }) => {
        if (command !== (protocol === "ca" ? CA.ECHO : PVA.ECHO)) return false;
        echoes.push(now);
        return silent;
    };
    /** Both sides have read everything that the other one has sent. */
    const isDelivered = () => {
        const own = channel.getTcpTransport()?.socket;
        const [peer] = server.tcp.connections;
        return !own || !peer || (own.bytesWritten === peer.bytesRead && peer.bytesWritten === own.bytesRead);
    };
    return {
        context, channel, server, echoes,
        lost: () => lost,
        /** The server can reply after each step, also when this computer is busy. */
        async run(seconds, step = 1) {
            for (const end = now + seconds; now < end && lost === undefined;) {
                now += step;
                await tickSeconds(t, step, undefined, step * 1000);
                await until("the messages do not arrive", isDelivered);
            }
        },
    };
}

for (const [description, env, echo, end] of [
    ["the default settings", {}, 16, 31],
    ["EPICS_CA_CONN_TMO", { EPICS_CA_CONN_TMO: "5" }, 5, 10],
    ["EPICS_CA_BEACON_PERIOD", { EPICS_CA_BEACON_PERIOD: "30" }, 31, 61],
    ["a very short EPICS_CA_BEACON_PERIOD", { EPICS_CA_BEACON_PERIOD: "1" }, 2, 7],
]) {
    test("CA: a silent server is asked and then disconnected with " + description, async t => {
        const w = await watch(t, "ca", env);
        await w.run(end + 5);
        // the last data arrived less than one second before
        assert.ok(Math.abs(w.echoes[0] - echo) <= 1, "echo after " + w.echoes);
        assert.equal(w.echoes.length, 1);
        assert.ok(Math.abs(w.lost() - end) <= 1, "lost after " + w.lost());
    });
}

test("PVA: a silent server is disconnected after EPICS_PVA_CONN_TMO", async t => {
    const w = await watch(t, "pva", { EPICS_PVA_CONN_TMO: "20" });
    await w.run(30);
    assert.ok(Math.abs(w.lost() - 20) <= 1, "lost after " + w.lost());
});

test("PVA: a server is not disconnected before EPICS_PVA_CONN_TMO, also when its last data came just before the next check", async t => {
    const w = await watch(t, "pva", { EPICS_PVA_CONN_TMO: "2" });
    // to 0.9 s, the sum of the steps is not exact
    await w.run(0.85, 0.1);
    for (const socket of w.server.tcp.connections) socket.write(Buffer.from([0xca, 2, 0x40, PVA.ECHO, 1, 0, 0, 0, 0]));
    await settle();
    await w.run(5, 0.1);
    assert.ok(w.lost() - 0.9 >= 2 && w.lost() - 0.9 < 3.2, "lost after " + w.lost());
});

test("PVA: a very short EPICS_PVA_CONN_TMO does not flood the server with echo messages", async t => {
    const w = await watch(t, "pva", { EPICS_PVA_CONN_TMO: "0.5" }, { silent: false });
    await w.run(20);
    assert.equal(w.lost(), undefined);
    assert.ok(w.echoes.length >= 19 && w.echoes.length <= 21, w.echoes.length + " echo messages in 20 s");
});

for (const [protocol, env] of [
    ["ca", { EPICS_CA_TCP_INACTIVE_TIMEOUT: "1" }], ["ca", { EPICS_CA_BEACON_PERIOD: "60" }], ["ca", { EPICS_CA_CONN_TMO: "2" }],
    ["pva", { EPICS_CA_TCP_INACTIVE_TIMEOUT: "1" }], ["pva", { EPICS_PVA_CONN_TMO: "200" }],
]) {
    test(protocol + ": an idle server stays connected with " + JSON.stringify(env), async t => {
        const w = await watch(t, protocol, env, { silent: false });
        await w.run(130, 4);
        assert.equal(w.lost(), undefined);
        assert.ok(w.echoes.length > 0);
    });
}

test("a change of the computer clock does not disconnect a server", async t => {
    const w = await watch(t, "ca", {}, { silent: false });
    await w.run(3);
    const now = Date.now;
    t.mock.method(Date, "now", () => now() - 7200000);
    await w.run(40, 4);
    assert.equal(w.lost(), undefined);
    assert.ok(w.echoes.length > 0);
});

test("a server that accepts the connection but never replies is given up", async t => {
    const pva = await new PvaServer().start();
    pva.onConnection = () => true;
    const context = await createContext(t, { pva });
    void context.createChannel("A", "pva");
    await tickSeconds(t, 2);
    assert.equal(context.getChannel("A", "pva").getStateStr(), "RESOLVED");
    // EPICS_PVA_CONN_TMO is 40 s, the silence is checked every second
    await tickSeconds(t, 40, undefined, 1000);
    await until("still waiting", () => context.getChannel("A", "pva").getStateStr() === "SEARCHING");
});
