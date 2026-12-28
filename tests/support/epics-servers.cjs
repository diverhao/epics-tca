// Small CA and PVA servers on loopback with random ports, and an epics-tca context that only talks to them.
// The messages are built by hand, so that a mistake in the encoder of epics-tca cannot hide itself.
const { createSocket } = require("node:dgram");
const { createServer } = require("node:net");
const { once } = require("node:events");
const { built } = require("./library.cjs");
const tca = built("index");
const { type_log_levels } = built("Global/GlobalMethods");

const host = "127.0.0.1";
// The tests mock the global timers. Real time is only needed to let the sockets deliver their data.
const { setTimeout: realSetTimeout } = globalThis;
const pause = (ms = 1) => new Promise(resolve => realSetTimeout(resolve, ms));

async function until(description, ready, timeout = 3000) {
    for (const start = performance.now(); performance.now() - start < timeout; await pause()) {
        if (ready()) return;
    }
    throw new Error("Timeout: " + description);
}

/** Give the sockets on both sides enough time to deliver everything that was sent. */
const settle = () => pause(25);

async function udpSocket() {
    const socket = createSocket("udp4");
    socket.bind(0, host);
    await once(socket, "listening");
    return socket;
}

/** A port below the range from which the system takes the ports of other sockets, e.g. in a test that runs at the same time. */
async function freePort() {
    for (;;) {
        const port = 20000 + Math.floor(Math.random() * 10000);
        const socket = createSocket("udp4");
        const isFree = await new Promise(resolve => {
            socket.once("listening", () => resolve(true)).once("error", () => resolve(false));
            socket.bind(port, host);
        });
        await new Promise(resolve => socket.close(resolve));
        if (isFree) return port;
    }
}

/** A TCP server whose connections can be refused, dropped and resumed on the same port. */
class TcpEndpoint {
    connections = new Set();
    accepted = 0;

    constructor(onConnection) {
        this.onConnection = onConnection;
    }

    async listen() {
        this.server = createServer({ noDelay: true }, socket => {
            this.accepted++;
            this.connections.add(socket);
            socket.on("close", () => this.connections.delete(socket));
            socket.on("error", () => {});
            this.onConnection(socket);
        });
        this.server.listen(this.port ?? 0, host);
        await once(this.server, "listening");
        this.port = this.server.address().port;
    }

    drop() {
        for (const socket of this.connections) socket.destroy();
    }

    /** From now on connections to this port are refused. */
    async refuse() {
        this.drop();
        if (this.server.listening) await new Promise(resolve => this.server.close(resolve));
    }
}

/**
 * TCP does not keep the borders of the messages: give the complete ones to the server, and keep the rest for the next data.
 *
 * @param sizeOf returns the size of the message that starts at this offset, or undefined if its header is not complete
 */
function receive(socket, sizeOf, onMessages) {
    let rest = Buffer.alloc(0);
    socket.on("data", data => {
        rest = Buffer.concat([rest, data]);
        let end = 0;
        for (let size; (size = sizeOf(rest, end)) !== undefined && end + size <= rest.length;) end += size;
        const complete = rest.subarray(0, end);
        rest = rest.subarray(end);
        onMessages(complete);
    });
}

// ------------------------------ Channel Access ------------------------------

const CA = {
    VERSION: 0, EVENT_ADD: 1, EVENT_CANCEL: 2, SEARCH: 6, ERROR: 11, CLEAR_CHANNEL: 12, BEACON: 13, READ_NOTIFY: 15,
    CREATE_CHAN: 18, WRITE_NOTIFY: 19, ACCESS_RIGHTS: 22, ECHO: 23, CREATE_CH_FAIL: 26, SERVER_DISCONN: 27,
};

function caMessage(command, { type = 0, count = 0, cid = 0, id = 0, payload = Buffer.alloc(0) } = {}) {
    const header = Buffer.alloc(16);
    [command, payload.length, type, count].forEach((value, index) => header.writeUInt16BE(value, index * 2));
    header.writeUInt32BE(cid, 8);
    header.writeUInt32BE(id, 12);
    return Buffer.concat([header, payload]);
}

/** DBR_TIME_DOUBLE */
function caTimeDouble(value, severity = 0) {
    const payload = Buffer.alloc(24);
    payload.writeUInt16BE(severity, 2);
    payload.writeDoubleBE(value, 16);
    return payload;
}

const caSize = (data, offset) => offset + 16 <= data.length ? 16 + data.readUInt16BE(offset + 2) : undefined;

function* caMessages(data) {
    for (let offset = 0; offset + 16 <= data.length;) {
        const size = data.readUInt16BE(offset + 2);
        yield {
            command: data.readUInt16BE(offset), type: data.readUInt16BE(offset + 4), count: data.readUInt16BE(offset + 6),
            cid: data.readUInt32BE(offset + 8), id: data.readUInt32BE(offset + 12),
            text: data.subarray(offset + 16, offset + 16 + size).toString().split("\0")[0],
            // of an EVENT_ADD
            mask: size === 16 ? data.readUInt16BE(offset + 16 + 12) : undefined,
        };
        offset += 16 + size;
    }
}

class CaServer {
    value = 1.5;
    searches = [];
    requests = [];
    nextServerID = 100;
    answerSearch = true;
    /** Return true to replace the normal reply. */
    onRequest = () => false;
    onConnection = () => false;

    async start() {
        this.udp = await udpSocket();
        this.udpPort = this.udp.address().port;
        this.tcp = new TcpEndpoint(socket => {
            if (this.onConnection(socket)) return;
            receive(socket, caSize, data => {
                for (const request of caMessages(data)) {
                    this.requests.push(request);
                    if (!this.onRequest(request, socket)) this.reply(request, socket);
                }
            });
        });
        await this.tcp.listen();
        this.udp.on("message", (data, { port }) => {
            for (const { command, id, text } of caMessages(data)) {
                if (command !== CA.SEARCH) continue;
                this.searches.push(text);
                if (this.answerSearch) this.udp.send(this.searchReply(id), port, host);
            }
        });
        return this;
    }

    searchReply(id) {
        return caMessage(CA.SEARCH, { type: this.tcp.port, cid: 0xffffffff, id, payload: Buffer.from([0, 13, 0, 0, 0, 0, 0, 0]) });
    }

    reply({ command, cid, id, type, count }, socket) {
        if (command === CA.VERSION) socket.write(caMessage(CA.VERSION, { count: 13 }));
        else if (command === CA.CREATE_CHAN) this.create(cid, socket);
        else if (command === CA.EVENT_ADD) socket.write(caMessage(CA.EVENT_ADD, { type, count: 1, cid: 1, id, payload: caTimeDouble(this.value) }));
        else if (command === CA.READ_NOTIFY) socket.write(caMessage(CA.READ_NOTIFY, { type, count: 1, cid: 1, id, payload: caTimeDouble(this.value) }));
        else if (command === CA.CLEAR_CHANNEL) socket.write(caMessage(CA.CLEAR_CHANNEL, { type, count, cid, id }));
        else if (command === CA.ECHO) socket.write(caMessage(CA.ECHO));
    }

    /** Create a channel of a double record. */
    create(cid, socket, { type = 6, count = 1, access = 3 } = {}) {
        socket.write(Buffer.concat([
            caMessage(CA.ACCESS_RIGHTS, { cid, id: access }),
            caMessage(CA.CREATE_CHAN, { type, count, cid, id: this.nextServerID++ }),
        ]));
    }

    requested(command) {
        return this.requests.filter(request => request.command === command);
    }

    async stop() {
        await this.tcp.refuse();
        this.udp.close();
    }
}

// ------------------------------- PV Access ----------------------------------

const PVA = {
    BEACON: 0, VALIDATION: 1, ECHO: 2, SEARCH: 3, SEARCH_RESPONSE: 4, CREATE_CHANNEL: 7, DESTROY_CHANNEL: 8, VALIDATED: 9,
    GET: 10, PUT: 11, MONITOR: 13, DESTROY_REQUEST: 15, GET_FIELD: 17,
};
const statusOk = Buffer.from([0xff]);
const statusError = text => Buffer.concat([Buffer.from([2]), pvaString(text), pvaString("")]);

/** The size is the number of bytes. From 254 on it takes four more bytes. */
function pvaString(text) {
    const bytes = Buffer.from(text);
    return Buffer.concat([bytes.length < 254 ? Buffer.from([bytes.length]) : Buffer.concat([Buffer.from([254]), uint32(bytes.length)]), bytes]);
}

/** @returns the text at this offset, and the offset behind it */
function readPvaString(data, offset) {
    const isLong = data[offset] === 254, start = offset + (isLong ? 5 : 1);
    const end = start + (isLong ? data.readUInt32LE(offset + 1) : data[offset]);
    return { text: data.toString("utf8", start, end), end };
}
const uint16 = value => { const data = Buffer.alloc(2); data.writeUInt16LE(value); return data; };
const uint32 = value => { const data = Buffer.alloc(4); data.writeUInt32LE(value); return data; };
const float64 = value => { const data = Buffer.alloc(8); data.writeDoubleLE(value); return data; };

/** flags: 0x40 from server, 0x80 big endian, 0x10 first, 0x30 middle and 0x20 last segment */
function pvaMessage(command, payload = Buffer.alloc(0), flags = 0x40) {
    const header = Buffer.from([0xca, 2, flags, command, 0, 0, 0, 0]);
    if (flags & 0x80) header.writeUInt32BE(payload.length, 4);
    else header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload]);
}

/** Description of a structure, e.g. { value: "double", alarm: { severity: "int" } } */
function pvaType(fields) {
    const codes = { double: 0x43, int: 0x22, long: 0x23, "double[]": 0x4b, string: 0x60, any: 0x82 };
    const parts = [Buffer.from([0x80]), pvaString(""), Buffer.from([Object.keys(fields).length])];
    for (const [name, type] of Object.entries(fields)) {
        parts.push(pvaString(name), typeof type === "string" ? Buffer.from([codes[type]]) : pvaType(type));
    }
    return Buffer.concat(parts);
}

const pvaAddress = (address, mapped = true) => Buffer.from([...Array(10).fill(0), ...(mapped ? [255, 255] : [0, 0]), ...address.split(".").map(Number)]);

function pvaSearchResponse(ids, port, { address = "0.0.0.0", mapped = true, found = 1 } = {}) {
    return pvaMessage(PVA.SEARCH_RESPONSE, Buffer.concat([
        Buffer.alloc(12, 7), uint32(1), pvaAddress(address, mapped), uint16(port), pvaString("tcp"),
        Buffer.from([found]), uint16(ids.length), ...ids.map(uint32),
    ]));
}

const pvaSize = (data, offset) => offset + 8 <= data.length ? 8 + (data[offset + 2] & 1 ? 0 : data.readUInt32LE(offset + 4)) : undefined;

function* pvaMessages(data) {
    for (let offset = 0; offset + 8 <= data.length;) {
        const control = data[offset + 2] & 1;
        const size = control ? 0 : data.readUInt32LE(offset + 4);
        yield { control, command: data[offset + 3], payload: data.subarray(offset + 8, offset + 8 + size) };
        offset += 8 + size;
    }
}

class PvaServer {
    type = { value: "double" };
    // changed bits, data and overrun bits of a monitor update or a GET reply
    update = Buffer.concat([Buffer.from([1, 2]), float64(1.5), Buffer.from([0])]);
    searches = [];
    requests = [];
    nextServerID = 0x07050301;
    answerSearch = true;
    onRequest = () => false;
    onConnection = () => false;

    async start() {
        this.udp = await udpSocket();
        this.udpPort = this.udp.address().port;
        this.tcp = new TcpEndpoint(socket => {
            if (this.onConnection(socket)) return;
            this.greet(socket);
            receive(socket, pvaSize, data => {
                for (const { control, command, payload } of pvaMessages(data)) {
                    if (control) continue;
                    const request = this.parse(command, Buffer.from(payload));
                    this.requests.push(request);
                    if (!this.onRequest(request, socket)) this.reply(request, socket);
                }
            });
        });
        await this.tcp.listen();
        this.udp.on("message", (data, { port }) => {
            for (const { command, payload } of pvaMessages(data)) {
                if (command !== PVA.SEARCH) continue;
                // sequence ID, flags, address, port, protocols, number of channels
                let offset = 4 + 4 + 16 + 2;
                offset += 1 + 1 + payload[offset + 1] + 2;
                const ids = [];
                while (offset < payload.length) {
                    ids.push(payload.readUInt32LE(offset));
                    const { text, end } = readPvaString(payload, offset + 4);
                    this.searches.push(text);
                    offset = end;
                }
                if (this.answerSearch) this.udp.send(pvaSearchResponse(ids, this.tcp.port), port, host);
            }
        });
        return this;
    }

    parse(command, payload) {
        if (command === PVA.CREATE_CHANNEL) {
            return { command, payload, cid: payload.readUInt32LE(2), name: readPvaString(payload, 6).text };
        }
        if (payload.length < 8) return { command, payload };
        return { command, payload, sid: payload.readUInt32LE(0), id: payload.readUInt32LE(4), subcommand: payload[8] };
    }

    greet(socket) {
        socket.write(Buffer.concat([
            pvaMessage(2, Buffer.alloc(0), 0x41), // control message: byte order
            pvaMessage(PVA.VALIDATION, Buffer.concat([uint32(65536), uint16(32767), Buffer.from([1]), pvaString("ca")])),
        ]));
    }

    reply(request, socket) {
        const { command, cid, sid, id, subcommand } = request;
        const send = (...payload) => socket.write(pvaMessage(command, Buffer.concat(payload)));
        if (command === PVA.VALIDATION) socket.write(pvaMessage(PVA.VALIDATED, statusOk));
        else if (command === PVA.ECHO) send(request.payload);
        else if (command === PVA.CREATE_CHANNEL) send(uint32(cid), uint32(this.nextServerID++), statusOk);
        else if (command === PVA.DESTROY_CHANNEL) send(uint32(sid), uint32(id));
        else if (command === PVA.GET_FIELD) send(uint32(id), statusOk, pvaType(this.type));
        else if ([PVA.GET, PVA.PUT, PVA.MONITOR].includes(command)) {
            if (subcommand === 0x08) send(uint32(id), Buffer.from([8]), statusOk, pvaType(this.type));
            else if (command === PVA.GET) send(uint32(id), Buffer.from([0x40]), statusOk, this.update.subarray(0, -1));
            else if (command === PVA.PUT) send(uint32(id), Buffer.from([0]), statusOk);
            else if (subcommand === 0x44) send(uint32(id), Buffer.from([0]), this.update);
        }
    }

    requested(command) {
        return this.requests.filter(request => request.command === command);
    }

    async stop() {
        await this.tcp.refuse();
        this.udp.close();
    }
}

// --------------------------------- client -----------------------------------

/**
 * Create a context that searches only on the given servers. The timers are mocked: time passes with t.mock.timers.tick().
 */
async function createContext(t, { ca, pva, env = {}, repeater = false, logLevel = type_log_levels.fatal + 1 } = {}) {
    for (const key of Object.keys(process.env)) if (/^(EPICS|PVXS)_/.test(key)) delete process.env[key];
    // the caRepeater of an EPICS installation would outlive the test
    delete process.env.PATH;
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1700000000000 });
    const context = new tca.Context({
        EPICS_CA_AUTO_ADDR_LIST: "NO", EPICS_CA_ADDR_LIST: host, EPICS_CA_SERVER_PORT: String(ca?.udpPort ?? await freePort()),
        EPICS_PVA_AUTO_ADDR_LIST: "NO", EPICS_PVA_ADDR_LIST: host, EPICS_PVA_BROADCAST_PORT: String(await freePort()),
        EPICS_CA_REPEATER_PORT: String(await freePort()), ...env,
    }, logLevel);
    const udp = context.getUdpTransport();
    // the search port of the server is not the beacon port of the client, both are on this computer
    udp.setPvaBroadcastAddresses(pva ? [[pva.udpPort, host]] : []);
    if (!ca) udp.setCaBroadcastAddresses([]);
    if (!repeater) {
        context.caRepeaterLauncher.start = async () => {};
        context.checkCaRepeater = () => {};
        udp.registerToCARepeater = () => {};
    }
    t.after(async () => {
        context.destroyHard();
        await ca?.stop();
        await pva?.stop();
    });
    await context.initialize();
    return context;
}

/** Let the clock run in small steps, with some real time in between for the messages. */
async function tickSeconds(t, seconds, ready = () => false, step = 100) {
    for (let time = 0; time < seconds * 1000 && !ready(); time += step) {
        t.mock.timers.tick(step);
        await pause(2);
    }
}

/** Let the clock run in steps of one search period until the condition is true. */
async function tickUntil(t, description, ready, maxSeconds = 5, step = 100) {
    await tickSeconds(t, maxSeconds, ready, step);
    await until(description, ready, 500);
}

/** Connect a channel, and fail if this does not happen. */
async function connect(t, context, name, protocol) {
    let channel;
    const creating = context.createChannel(name, protocol).then(result => { channel = result; });
    // The search needs the clock. It stands still while the server is being connected, else a busy computer loses against a timeout.
    await until(protocol + "://" + name + " is not connected", () => {
        if (context.getChannel(name, protocol)?.getStateStr() === "SEARCHING") t.mock.timers.tick(50);
        return channel !== undefined;
    });
    await creating;
    return channel;
}

module.exports = {
    tca, host, pause, until, settle, udpSocket, freePort, tickSeconds, tickUntil, connect, createContext,
    CA, CaServer, caMessage, caTimeDouble, caMessages,
    PVA, PvaServer, pvaMessage, pvaType, pvaString, pvaSearchResponse, pvaAddress, statusOk, statusError, uint16, uint32, float64,
};
