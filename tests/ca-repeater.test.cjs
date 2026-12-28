// The CA repeater forwards the beacons of the IOCs. The library starts one if there is none, and registers with it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createSocket, Socket } = require("node:dgram");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, dirname, join } = require("node:path");
const { built } = require("./support/library.cjs");
const { isRunning, readProcessIds, stopAll } = require("./support/child-process.cjs");
const { tca, host, pause, until, udpSocket, freePort, createContext, CA, caMessage, caMessages } = require("./support/epics-servers.cjs");
const { CARepeater, GlobalMethods } = tca;
const { portIsBoundInUdp } = built("UDPTransport/portIsBoundInUdp");
const { CARepeaterClient } = built("CARepeater/CARepeaterClient");
const { CARepeaterLauncher } = built("CARepeater/CARepeaterLauncher");

const REPEATER_REGISTER = 0x18, REPEATER_CONFIRM = 0x11;
/** Milliseconds. A busy computer needs some seconds to start a thread or a program. */
const START_TIME = 10000;

const isRegistering = context => context.getUdpTransport().getPromises().getAllPromiseNames().includes("CA_REPEATER_CONFIRM");

test("one CA repeater is started, gives us the beacons, and ends with the context", async t => {
    const context = await createContext(t, { repeater: true });
    const port = context.getEnv("EPICS_CA_REPEATER_PORT");
    const launcher = context.caRepeaterLauncher;
    await until("no thread", () => launcher.thread !== undefined);
    const { thread } = launcher;
    let hasExited = false;
    thread.once("exit", () => { hasExited = true; });
    // The first messages are sent before the repeater is ready. The port is not checked, because a check takes it for a moment.
    await until("no confirmation", () => {
        if (isRegistering(context)) t.mock.timers.tick(100);
        return !isRegistering(context);
    }, START_TIME);

    const ioc = await client(t);
    ioc.socket.send(caMessage(CA.BEACON, { type: 13, count: 5064, cid: 1 }), port, host);
    await until("no beacon", () => context.getUdpTransport().getCaBeacon(host + ":5064") !== undefined);

    t.mock.timers.tick(20000);
    await pause(50);
    assert.equal(launcher.thread, thread, "the repeater is running, there is no need for another one");
    context.destroyHard();
    await until("the repeater stays", () => hasExited);
});

test("the registration with another CA repeater is repeated, and goes on until it is confirmed", async t => {
    const repeater = createSocket({ type: "udp4", reuseAddr: true });
    t.after(() => repeater.close());
    await new Promise(resolve => repeater.bind(0, resolve));
    let registrations = 0;
    let confirm = false;
    repeater.on("message", (data, { port }) => {
        for (const { command } of caMessages(data)) {
            if (command !== REPEATER_REGISTER) continue;
            registrations++;
            if (confirm) repeater.send(caMessage(REPEATER_CONFIRM), port, host);
        }
    });
    const context = await createContext(t, { repeater: true, env: { EPICS_CA_REPEATER_PORT: String(repeater.address().port) } });
    const tick = async seconds => {
        const before = registrations;
        for (let i = 0; i < seconds; i++) {
            t.mock.timers.tick(1000);
            await pause(1);
            if (confirm) await until("no confirmation", () => !isRegistering(context));
        }
        return registrations - before;
    };
    await until("the check of the port", () => !context.caRepeaterLauncher.isStarting);
    assert.equal(context.caRepeaterLauncher.thread, undefined);
    // the check of the repeater after 20 s starts a new registration in the middle of this one
    await tick(25);
    await until("too few registrations", () => registrations >= 25);
    confirm = true;
    await tick(2);
    assert.equal(await tick(10), 0);
    assert.equal(await tick(20), 1);
});

// ------------------- the program of an EPICS installation -------------------

/** Stand-in for caRepeater: it takes the port, unless it is broken, and writes its process ID to a file. It ends after 20 s. */
const programCode = isBroken => `#!${process.execPath}
const report = () => require("fs").appendFileSync(__filename + ".started", process.pid + "\\n");
if (${isBroken}) {
    report();
    process.exit(1);
}
require("dgram").createSocket("udp4").bind(Number(process.env.EPICS_CA_REPEATER_PORT), report);
setTimeout(() => process.exit(), 20000);
`;

/** A folder like bin/<architecture> of EPICS base, with this program in it. */
function installRepeater(t, code = programCode(false)) {
    const folder = mkdtempSync(join(tmpdir(), "tca-repeater-"));
    const file = join(folder, "base", "bin", "arch", "caRepeater");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, code, { mode: 0o755 });
    t.after(() => {
        try {
            stopAll(file + ".started");
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
    return { base: join(folder, "base"), bin: dirname(file), processes: () => readProcessIds(file + ".started") };
}

async function createLauncher(t, env) {
    const saved = Object.fromEntries(["PATH", "EPICS_BASE", "EPICS_HOST_ARCH"].map(name => [name, process.env[name]]));
    const setEnv = values => {
        for (const [name, value] of Object.entries(values)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    };
    setEnv({ PATH: undefined, EPICS_BASE: undefined, EPICS_HOST_ARCH: undefined, ...env });
    t.mock.method(GlobalMethods, "errorLog", () => {});
    const port = await freePort();
    const launcher = new CARepeaterLauncher(port, 20);
    t.after(async () => {
        launcher.quit();
        await until("the thread stays", () => launcher.thread === undefined);
        setEnv(saved);
    });
    const threadAnswers = async () => {
        await until("no thread", () => launcher.thread !== undefined, START_TIME);
        const { socket, received } = await client(t);
        for (let i = 0; i < 300 && received.length === 0; i++) {
            socket.send(Buffer.alloc(0), port, host);
            await pause(10);
        }
        assert.equal(received[0]?.command, REPEATER_CONFIRM);
    };
    return { launcher, port, threadAnswers };
}

test("the caRepeater of an EPICS installation is started once with our port, and goes on after the program", async t => {
    for (const place of ["PATH", "EPICS_BASE"]) {
        const { base, bin, processes } = installRepeater(t);
        const { launcher, port } = await createLauncher(t, place === "PATH"
            ? { PATH: ["relative", join(base, "nothing"), "", bin].join(delimiter) }
            : { PATH: join(base, "nothing"), EPICS_BASE: base, EPICS_HOST_ARCH: "arch" });
        await Promise.all([launcher.start(), launcher.start()]);
        await until("not started", () => processes().length > 0, START_TIME);
        assert.equal(await portIsBoundInUdp(port), true);
        await launcher.start();
        assert.equal(launcher.thread, undefined);
        launcher.quit();
        const [pid, ...others] = processes();
        assert.deepEqual(others, []);
        assert.equal(isRunning(pid), true);
        process.kill(pid);
        await until("the process is still in the list of the system", () => !isRunning(pid));
    }
});

test("our thread takes over when the caRepeater of the installation does not work", async t => {
    const broken = installRepeater(t, programCode(true));
    const notExecutable = installRepeater(t, "#!/no/such/program\n");
    for (const { bin, processes } of [broken, notExecutable]) {
        const { launcher, threadAnswers } = await createLauncher(t, { PATH: bin });
        await launcher.start();
        await threadAnswers();
        await launcher.start();
        assert.equal(processes().length, bin === broken.bin ? 1 : 0);
    }
    // it was killed after some time
    const { bin, processes } = installRepeater(t);
    const { launcher, threadAnswers } = await createLauncher(t, { PATH: bin });
    await launcher.start();
    await until("not started", () => processes().length > 0, START_TIME);
    process.kill(processes()[0]);
    await threadAnswers();
    assert.equal(processes().length, 1);
});

test("a port that cannot be checked is not taken for a running repeater, and the next check starts one", async t => {
    const { launcher, port, threadAnswers } = await createLauncher(t);
    const bind = t.mock.method(Socket.prototype, "bind", function () {
        process.nextTick(() => this.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" })));
        return this;
    });
    await assert.rejects(portIsBoundInUdp(port), /too many/);
    assert.equal(await CARepeaterClient.prototype.isAlive.call({ port }), true, "a client is not removed because of this");
    await launcher.start();
    assert.equal(launcher.thread, undefined);
    bind.mock.restore();
    await launcher.start();
    await threadAnswers();
});

test("nothing is started while another repeater is running, or when the program ends", async t => {
    const { bin, processes } = installRepeater(t);
    const running = await createLauncher(t, { PATH: bin });
    const repeater = createSocket("udp4");
    let isOpen = true;
    repeater.once("close", () => { isOpen = false; });
    t.after(() => { if (isOpen) repeater.close(); });
    await new Promise(resolve => repeater.bind(running.port, resolve));
    await running.launcher.start();

    const ending = await createLauncher(t, { PATH: bin });
    const starting = ending.launcher.start();
    ending.launcher.quit();
    await starting;
    await ending.launcher.start();

    const started = processes();
    // the other repeater ends, and the next check finds the port free
    await new Promise(resolve => repeater.close(resolve));
    assert.deepEqual([running.launcher.thread, ending.launcher.thread, started], [undefined, undefined, []]);
    await running.launcher.start();
    await until("not started", () => processes().length > 0, START_TIME);
    assert.equal(running.launcher.thread, undefined);
});

// ------------------------------- our repeater --------------------------------

/** Run a repeater in this thread, on a free port. */
async function startRepeater(t, clientCheckTime = 0.05) {
    const port = await freePort();
    const logLevel = GlobalMethods.logLevel;
    const repeater = new CARepeater(port, clientCheckTime);
    t.after(() => {
        repeater.quit();
        GlobalMethods.logLevel = logLevel;
    });
    await repeater.run();
    await until("not listening", () => { try { return repeater.socket.address().port === port; } catch { return false; } });
    return { repeater, port };
}

async function client(t) {
    const socket = await udpSocket();
    const received = [];
    socket.on("message", data => received.push(...caMessages(data)));
    let isOpen = true;
    const close = () => { if (isOpen) socket.close(); isOpen = false; };
    t.after(close);
    return { socket, received, close };
}

test("a client can register with an empty message, as libca does, and an address in a beacon is kept", async t => {
    const { repeater, port } = await startRepeater(t);
    const clients = [await client(t), await client(t)];
    clients[0].socket.send(Buffer.alloc(0), port, host);
    clients[1].socket.send(caMessage(REPEATER_REGISTER, { id: 0x7f000001 }), port, host);
    await until("not confirmed", () => clients.every(({ received }) => received.length === 1));
    for (const { received } of clients) assert.deepEqual([received[0].command, received[0].id], [REPEATER_CONFIRM, 0x7f000001]);
    const ioc = await client(t);
    // an IOC does not send its address, a program that relays beacons does
    ioc.socket.send(caMessage(CA.BEACON, { type: 13, count: 5064, cid: 1 }), port, host);
    ioc.socket.send(caMessage(CA.BEACON, { type: 13, count: 5064, cid: 2, id: 0x0a010203 }), port, host);
    await until("no beacons", () => clients.every(({ received }) => received.length === 3));
    for (const { received } of clients) assert.deepEqual(received.slice(1).map(({ cid, id }) => [cid, id]), [[1, 0x7f000001], [2, 0x0a010203]]);

    clients[0].close();
    await until("the closed client stays", () => repeater.clients.size === 1);
    clients[1].socket.send(Buffer.alloc(0), port, host);
    await until("not confirmed again", () => clients[1].received.length === 4);
});

test("the repeater ends completely after an error of its socket", async t => {
    const { repeater, port } = await startRepeater(t);
    const clients = await Promise.all([1, 2, 3, 4, 5].map(() => client(t)));
    for (const { socket } of clients) socket.send(Buffer.alloc(0), port, host);
    await until("not registered", () => clients.every(({ received }) => received.length === 1));
    const sockets = [...repeater.clients.values()].map(({ socket }) => socket);
    t.mock.method(GlobalMethods, "errorLog", () => {});
    repeater.socket.emit("error", new Error("broken"));
    assert.equal(repeater.clients.size, 0);
    for (const socket of [repeater.socket, ...sockets]) assert.throws(() => socket.address());
    assert.equal(repeater.checkClientsInterval._destroyed, true);
});
