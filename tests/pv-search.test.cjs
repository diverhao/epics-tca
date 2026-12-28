// The UDP packets that search the PVs: where they are sent, how full they are, and searches of other programs on this computer
const { test } = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns");
const os = require("node:os");
const { Socket } = require("node:dgram");
const { settle, connect, createContext, CA, CaServer, caMessages, PVA, PvaServer, pvaMessage, pvaAddress, pvaString, uint16, uint32 } = require("./support/epics-servers.cjs");

const lan = (address, mac = "a4:83:e7:00:00:01") => [{ address, netmask: "255.255.255.0", family: "IPv4", mac, internal: false }];

/** Nothing is sent in these tests, the packets are collected instead. */
function catchPackets(t) {
    const packets = [];
    t.mock.method(Socket.prototype, "send", function (data, port, address, callback) {
        packets.push({ data: Buffer.from(data), to: address + ":" + port });
        callback?.(null);
    });
    return packets;
}

const search = (context, protocol, names) => names.forEach(name => void context.createChannel(name, protocol));

test("PVA search packets are full, also with long names", async t => {
    const packets = catchPackets(t);
    const context = await createContext(t);
    context.getUdpTransport().setPvaBroadcastAddresses([[5076, "192.0.2.1"]]);
    const names = Array.from({ length: 500 }, (_, i) => "SYS:DEV" + String(i).padStart(4, "0") + ":READBACK");
    // the size of this name takes 5 bytes, and this one has more bytes than characters
    names.push("L" + "o".repeat(298) + "g", "\u00b5".repeat(200));
    search(context, "pva", names);
    t.mock.timers.tick(225);
    const found = [];
    for (const { data } of packets) {
        assert.ok(data.length <= 1024, data.length + " bytes");
        assert.equal(data.readUInt32LE(4), data.length - 8);
        const count = data.readUInt16LE(39);
        let offset = 41;
        for (let i = 0; i < count; i++) {
            const isLong = data[offset + 4] === 0xfe;
            const size = isLong ? data.readUInt32LE(offset + 5) : data[offset + 4];
            offset += isLong ? 9 : 5;
            found.push(data.toString("utf8", offset, offset + size));
            offset += size;
        }
        assert.equal(offset, data.length);
    }
    assert.deepEqual(found, names);
    // 41 bytes, and 25 bytes for each short name
    assert.equal(packets.length, Math.ceil(500 / Math.floor((1024 - 41) / 25)) + 1);
});

test("CA search packets start with the version", async t => {
    const packets = catchPackets(t);
    const context = await createContext(t);
    context.getUdpTransport().setCaBroadcastAddresses([[5064, "192.0.2.1"]]);
    const names = Array.from({ length: 100 }, (_, i) => "SYS:DEV" + i);
    search(context, "ca", names);
    t.mock.timers.tick(100);
    const messages = packets.map(({ data }) => [...caMessages(data)]);
    for (const [first] of messages) assert.deepEqual([first.command, first.count], [CA.VERSION, 13]);
    assert.deepEqual(messages.flatMap(list => list.slice(1).map(({ text }) => text)), names);
    assert.ok(packets.every(({ data }) => data.length <= 1024));
    assert.equal(packets.length, Math.ceil(100 / Math.floor((1024 - 16) / 32)));
});

test("only searches to the address of one computer have the flag for unicast", async t => {
    t.mock.method(os, "networkInterfaces", () => ({ en0: lan("10.1.1.5") }));
    const packets = catchPackets(t);
    const context = await createContext(t);
    context.getUdpTransport().setPvaBroadcastAddresses(["10.1.1.255", "10.1.1.7", "10.2.2.255", "224.0.0.128", "255.255.255.255", "127.0.0.1"].map(address => [5076, address]));
    search(context, "pva", ["A"]);
    t.mock.timers.tick(225);
    assert.deepEqual(packets.map(({ data, to }) => [to.split(":")[0], data[12]]), [
        ["10.1.1.255", 0], ["10.1.1.7", 0x80], ["10.2.2.255", 0x80], ["224.0.0.128", 0], ["255.255.255.255", 0], ["127.0.0.1", 0x80],
    ]);
});

test("the networks of all interfaces with a MAC address are searched", async t => {
    const interfaces = {
        lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true }],
        en0: [...lan("10.1.1.5", "00:00:0c:12:34:56"), { address: "fe80::1", netmask: "ffff::", family: "IPv6", mac: "00:00:0c:12:34:56" }],
        en1: lan("10.2.2.5"), en2: lan("10.2.2.6"),
    };
    t.mock.method(os, "networkInterfaces", () => interfaces);
    catchPackets(t);
    const auto = { EPICS_CA_AUTO_ADDR_LIST: "YES", EPICS_CA_ADDR_LIST: "gw:5070 10.3.3.3", EPICS_CA_SERVER_PORT: "6064" };
    const context = await createContext(t, { ca: { udpPort: 6064, stop() {} }, env: auto });
    assert.deepEqual(context.getUdpTransport().getCaBroadcastAddresses(), [[5070, "gw"], [6064, "10.3.3.3"], [6064, "10.1.1.255"], [6064, "10.2.2.255"]]);
});

test("a network that comes up or changes later is searched, too", async t => {
    let interfaces = {};
    const list = t.mock.method(os, "networkInterfaces", () => interfaces);
    const packets = catchPackets(t);
    const auto = { EPICS_CA_AUTO_ADDR_LIST: "YES", EPICS_CA_ADDR_LIST: "10.8.8.8", EPICS_CA_MAX_SEARCH_PERIOD: "300" };
    const context = await createContext(t, { ca: { udpPort: 6064, stop() {} }, env: auto });
    const restart = t.mock.method(context, "beaconAnomalyCallback");
    search(context, "ca", ["A"]);
    /** The addresses that are searched in the next seconds while the computer has these networks. */
    const searched = (present, seconds = 12) => {
        interfaces = present;
        packets.length = 0;
        for (let time = 0; time < seconds; time += 0.1) t.mock.timers.tick(100);
        return [...new Set(packets.map(({ to }) => to))].sort();
    };
    const [office, control, other] = ["10.1.1", "10.2.2", "10.3.3"].map(net => lan(net + ".5"));
    const targets = (...nets) => ["10.8.8.8:6064", ...nets.map(net => net + ".255:6064")].sort();
    assert.deepEqual(searched({}), targets("255.255.255"), "no network at the start");
    assert.deepEqual(searched({ en0: office }).slice(0, 2), targets("10.1.1"));
    // the search has become slow, a new network is searched at once nevertheless
    searched({ en0: office }, 600);
    list.mock.resetCalls();
    assert.deepEqual(searched({ en0: office }, 100), []);
    assert.ok(list.mock.callCount() <= 11, "only a look every 10 s");
    assert.equal(restart.mock.callCount(), 1);
    assert.deepEqual(searched({ en0: office, en1: control }), targets("10.1.1", "10.2.2"));
    assert.equal(restart.mock.callCount(), 2);

    // the order does not matter, and without a network the last addresses are kept
    searched({ en1: control, en0: office });
    searched({});
    list.mock.mockImplementation(() => { throw new Error("EMFILE"); });
    searched({});
    list.mock.mockImplementation(() => interfaces);
    assert.deepEqual(context.getUdpTransport().getCaBroadcastAddresses(), [[6064, "10.8.8.8"], [6064, "10.1.1.255"], [6064, "10.2.2.255"]]);
    assert.equal(restart.mock.callCount(), 2);
    assert.deepEqual(searched({ en0: other }), targets("10.3.3"));

    // addresses from outside are used as they are
    context.getUdpTransport().setCaBroadcastAddresses([[5064, "192.0.2.1"]]);
    context.beaconAnomalyCallback();
    assert.deepEqual(searched({ en0: office }), ["192.0.2.1:5064"]);
});

test("a host name is looked up once, and again after a minute if it is not found", async t => {
    const packets = catchPackets(t);
    const known = { gw: "10.1.1.1", alias: "10.1.1.1" };
    const lookup = t.mock.method(dns.promises, "lookup", async host => {
        if (!known[host]) throw new Error("ENOTFOUND " + host);
        return { address: known[host], family: 4 };
    });
    const context = await createContext(t);
    context.getUdpTransport().setCaBroadcastAddresses([[5064, "gw"], [5064, "alias"], [5064, "late"], [5064, "localhost"]]);
    search(context, "ca", ["A"]);
    t.mock.timers.tick(100);
    await settle();
    packets.length = 0;
    t.mock.timers.tick(20000);
    const targets = () => [...new Set(packets.map(({ to }) => to))].sort();
    assert.deepEqual(targets(), ["10.1.1.1:5064", "127.0.0.1:5064"]);
    assert.deepEqual(lookup.mock.calls.map(call => call.arguments[0]), ["gw", "alias", "late"]);
    known.late = "10.1.1.3";
    t.mock.timers.tick(45000);
    await settle();
    packets.length = 0;
    // the search is restarted for this address
    t.mock.timers.tick(200);
    assert.deepEqual(targets(), ["10.1.1.1:5064", "10.1.1.3:5064", "127.0.0.1:5064"]);
    assert.equal(lookup.mock.callCount(), 4);
});

test("an address that cannot be reached is reported once", async t => {
    const context = await createContext(t);
    context.getUdpTransport().setCaBroadcastAddresses([[5064, "192.0.2.1"]]);
    const { GlobalMethods } = require("./support/epics-servers.cjs").tca;
    const report = t.mock.method(GlobalMethods, "errorLog", () => {});
    let error = new Error("EHOSTUNREACH");
    t.mock.method(Socket.prototype, "send", (data, port, address, callback) => callback(error));
    search(context, "ca", ["A"]);
    t.mock.timers.tick(2000);
    assert.equal(report.mock.callCount(), 1);
    error = null;
    t.mock.timers.tick(2000);
    error = new Error("EHOSTUNREACH");
    t.mock.timers.tick(10000);
    assert.equal(report.mock.callCount(), 2);
});

const searchRequest = (flags, address) => pvaMessage(PVA.SEARCH, Buffer.concat([
    uint32(7), Buffer.from([flags, 0, 0, 0]), pvaAddress(address), uint16(6000), Buffer.from([1]), pvaString("tcp"), uint16(1), uint32(9), pvaString("PV"),
]), 0);

for (const [description, sender, address, tag, reply] of [
    ["a program on this computer", "10.1.1.5", "0.0.0.0", "10.1.1.5", "10.1.1.5"],
    ["another computer", "10.7.7.7", "0.0.0.0", "0.0.0.0", "10.7.7.7"],
    ["a client that sends its address", "10.7.7.7", "10.7.7.8", "0.0.0.0", "10.7.7.8"],
]) {
    test("a PVA search from " + description + " is forwarded to the other PVA programs on this computer", async t => {
        t.mock.method(os, "networkInterfaces", () => ({ en0: lan("10.1.1.5") }));
        const packets = catchPackets(t);
        const context = await createContext(t);
        const udp = context.getUdpTransport();
        udp.messageHandler(searchRequest(0x81, address), { address: sender, port: 1 });
        // without the flag: a broadcast, or a search that is forwarded already
        udp.messageHandler(searchRequest(1, address), { address: sender, port: 1 });
        udp.messageHandler(searchRequest(0x80, address).subarray(0, 30), { address: sender, port: 1 });
        assert.equal(packets.length, 1);
        assert.equal(packets[0].to, "224.0.0.128:" + udp.getPvaBeaconPort());
        const originTag = Buffer.concat([Buffer.from([0xca, 2, 0, 0x16]), uint32(16), pvaAddress(tag)]);
        assert.equal(packets[0].data.toString("hex"), Buffer.concat([originTag, searchRequest(1, reply)]).toString("hex"));
    });
}

test("the search gets slower, and stops when the PV is found", async t => {
    for (const [protocol, Server, step] of [["ca", CaServer, 0.1], ["pva", PvaServer, 0.225]]) {
        const server = await new Server().start();
        server.answerSearch = false;
        const context = await createContext(t, { [protocol]: server, env: { EPICS_CA_MAX_SEARCH_PERIOD: "60", EPICS_PVA_MAX_SEARCH_PERIOD: "10" } });
        const channel = { found: undefined };
        void context.createChannel("A", protocol).then(result => { channel.found = result; });
        const [udp] = [context.getUdpTransport()];
        const times = [];
        t.mock.method(udp, "send", () => { times.push(tick); });
        let tick = 0;
        for (tick = 1; tick < 3000; tick++) t.mock.timers.tick(step * 1000);
        const max = protocol === "ca" ? 600 : 44;
        const expected = [];
        let last = 1;
        for (; last <= max * 2; last *= 2) expected.push(last);
        for (last = last / 2 + max; last < 3000; last += max) expected.push(last);
        assert.deepEqual(times, expected);
        udp.send.mock.restore();
        server.answerSearch = true;
        context.beaconAnomalyCallback();
        assert.equal((await connect(t, context, "A", protocol)).getStateStr(), "CREATED");
        server.searches.length = 0;
        t.mock.timers.tick(1000);
        await settle();
        assert.equal(server.searches.length, 0);
        t.mock.timers.reset();
    }
});

test("a very long search period only stops the regular search", async t => {
    const ca = await new CaServer().start();
    ca.answerSearch = false;
    const context = await createContext(t, { ca, env: { EPICS_CA_MAX_SEARCH_PERIOD: "1e9" } });
    void context.createChannel("A", "ca");
    t.mock.timers.tick(60000);
    await settle();
    // 0.1, 0.2, 0.4 s and so on
    assert.equal(ca.searches.length, 10);
});
