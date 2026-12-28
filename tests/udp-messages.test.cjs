// Search replies, beacons and damaged packets. Everybody on the network can send them.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isIP } = require("node:net");
const { built } = require("./support/library.cjs");
const {
    tca, pause, settle, until, connect, createContext, CA, CaServer, caMessage, PVA, PvaServer, pvaMessage, pvaSearchResponse, pvaAddress, pvaString, uint16,
} = require("./support/epics-servers.cjs");

const { ipv6NumberArrayToString } = built("Global/GlobalMethods");

const from = address => ({ address, port: 1234 });

test("damaged UDP packets are ignored", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const udp = context.getUdpTransport();
    const search = pvaSearchResponse([1], 5075);
    const packets = [
        Buffer.alloc(0), Buffer.from([0xca]), Buffer.from([0xca, 2]), Buffer.from([0]), Buffer.alloc(15), Buffer.alloc(16),
        ...[...search.keys()].map(size => search.subarray(0, size)),
        pvaMessage(PVA.BEACON, Buffer.alloc(5)), caMessage(CA.SEARCH), Buffer.from("GET / HTTP/1.1\r\n\r\n"), Buffer.alloc(100, 0xff), Buffer.alloc(100, 0xca),
    ];
    for (const packet of packets) assert.doesNotThrow(() => udp.messageHandler(packet, from("127.0.0.1")));
    const channel = await connect(t, context, "A", "ca");
    assert.equal(channel.getStateStr(), "CREATED");
});

/** Send a reply for a channel that is searched, and get the address where it is connected to. */
async function resolvedAddress(t, protocol, reply, sender) {
    const context = await createContext(t);
    const connected = [];
    void context.createChannel("A", protocol);
    const channel = context.getChannel("A", protocol);
    channel.createTcpTransport = (...address) => {
        connected.push(address);
        throw new Error("only the address is of interest");
    };
    context.getUdpTransport().messageHandler(reply(channel.getChannelClientID()), from(sender));
    await settle();
    return connected[0];
}

for (const [description, options, expected] of [
    ["the IPv4 wildcard", { address: "0.0.0.0" }, ["192.0.2.10", 5075]],
    ["the IPv6 wildcard", { address: "0.0.0.0", mapped: false }, ["192.0.2.10", 5075]],
    ["its address", { address: "192.0.2.20" }, ["192.0.2.20", 5075]],
    ["that it does not have the PV", { found: 0 }, undefined],
]) {
    test("PVA search reply of a server that sends " + description, async t => {
        assert.deepEqual(await resolvedAddress(t, "pva", id => pvaSearchResponse([id], 5075, options), "192.0.2.10"), expected);
    });
}

test("the IPv6 address of a PVA server is written with one group of zeros left out", () => {
    for (const [bytes, expected] of [
        ["20010db8000000000001000000000001", "2001:db8::1:0:0:1"], ["00000000000000000000000000000001", "::1"],
        ["fe800000000000000000000000000000", "fe80::"], ["00000000000000000000000000000000", "::"],
        ["20010db8000000010002000300040005", "2001:db8:0:1:2:3:4:5"], ["00000000000000000000ffffc0000214", "192.0.2.20"],
    ]) {
        assert.equal(ipv6NumberArrayToString([...Buffer.from(bytes, "hex")]), expected);
        assert.notEqual(isIP(expected), 0);
    }
});

for (const [description, options, expected] of [
    ["an IOC", { cid: 0xffffffff, payload: Buffer.from([0, 13, 0, 0, 0, 0, 0, 0]) }, ["192.0.2.10", 5070]],
    ["a name server", { cid: 0xc0000214, payload: Buffer.from([0, 13, 0, 0, 0, 0, 0, 0]) }, ["192.0.2.20", 5070]],
    ["an IOC before CA 4.8", { cid: 3, payload: Buffer.from([0, 7, 0, 0, 0, 0, 0, 0]) }, ["192.0.2.10", 5070]],
]) {
    test("CA search reply of " + description, async t => {
        assert.deepEqual(await resolvedAddress(t, "ca", id => caMessage(CA.SEARCH, { type: 5070, id, ...options }), "192.0.2.10"), expected);
    });
}

const caBeacon = (id, port = 5064, address = 0xc000020a) => caMessage(CA.BEACON, { type: 13, count: port, cid: id, id: address });
const pvaBeacon = (guid, changes = 0) => pvaMessage(PVA.BEACON, Buffer.concat([
    Buffer.alloc(12, guid), Buffer.from([0, 0]), uint16(changes), pvaAddress("0.0.0.0"), uint16(5075), pvaString("tcp"), Buffer.from([0xff]),
]));

test("each PVA server has its own beacon record", async t => {
    const context = await createContext(t);
    let anomalies = 0;
    t.mock.method(context, "beaconAnomalyCallback", () => { anomalies++; });
    const udp = context.getUdpTransport();
    const beacons = (...changes) => {
        udp.messageHandler(pvaBeacon(1, changes[0]), from("192.0.2.1"));
        udp.messageHandler(pvaBeacon(2, changes[1]), from("192.0.2.2"));
    };
    for (let i = 0; i < 5; i++) beacons(0, 0);
    assert.equal(anomalies, 2, "two new servers");
    beacons(0, 1);
    beacons(0, 1);
    assert.equal(anomalies, 3, "the channels of one server changed");
    udp.messageHandler(pvaBeacon(3, 1), from("192.0.2.2"));
    udp.messageHandler(pvaBeacon(3, 1), from("192.0.2.2"));
    assert.equal(anomalies, 4, "one server was restarted");
});

test("only the beacons of CA servers that are started later are an anomaly", async t => {
    const context = await createContext(t);
    let anomalies = 0;
    t.mock.method(context, "beaconAnomalyCallback", () => { anomalies++; });
    const udp = context.getUdpTransport();
    const beacon = (id, port, seconds) => {
        t.mock.timers.tick(seconds * 1000);
        udp.messageHandler(caBeacon(id, port), from("127.0.0.1"));
    };
    // it was running before us
    for (let id = 100; id < 105; id++) beacon(id, 5064, id === 100 ? 5 : 15);
    assert.equal(anomalies, 0);
    // an IOC sends its first beacons quickly
    beacon(0, 5070, 10);
    beacon(1, 5070, 0.04);
    assert.equal(anomalies, 1);
});

test("the record of a server without beacons is removed", async t => {
    const context = await createContext(t);
    const anomaly = t.mock.method(context, "beaconAnomalyCallback", () => {});
    const udp = context.getUdpTransport();
    const beacon = id => udp.messageHandler(caBeacon(id), from("127.0.0.1"));
    for (let id = 0; id < 5; id++) {
        beacon(id);
        t.mock.timers.tick(15000);
    }
    assert.ok(udp.getCaBeacon("192.0.2.10:5064"));
    t.mock.timers.tick(46000);
    assert.equal(udp.getCaBeacon("192.0.2.10:5064"), undefined);

    // a PVXS server sends its beacons every 180 s when it is running for a while
    for (let i = 0; i < 4; i++) {
        udp.messageHandler(pvaBeacon(1), from("192.0.2.1"));
        t.mock.timers.tick(180000);
    }
    assert.equal(anomaly.mock.callCount(), 1);
    t.mock.timers.tick(181000);
    udp.messageHandler(pvaBeacon(1), from("192.0.2.1"));
    assert.equal(anomaly.mock.callCount(), 2, "it is a new server again");
});

test("the beacons of a server that replaces another one at the same address may have no numbers", async t => {
    const context = await createContext(t);
    const anomaly = t.mock.method(context, "beaconAnomalyCallback", () => {});
    const udp = context.getUdpTransport();
    const beacon = (type, cid, seconds) => {
        t.mock.timers.tick(seconds * 1000);
        udp.messageHandler(caMessage(CA.BEACON, { type, count: 5064, cid, id: 0xc000020a }), from("127.0.0.1"));
    };
    for (let id = 0; id < 5; id++) beacon(13, id, 15);
    const before = anomaly.mock.callCount();
    for (let i = 0; i < 5; i++) beacon(9, 0, 15);
    const afterChange = anomaly.mock.callCount();
    assert.equal(afterChange, before + 1, "it is a new server");
    // the period of the new server is still watched
    beacon(9, 0, 50);
    assert.equal(anomaly.mock.callCount(), afterChange + 1);
});

test("a beacon without a port belongs to the default port", async t => {
    const context = await createContext(t);
    const udp = context.getUdpTransport();
    udp.messageHandler(caBeacon(1, 0), from("127.0.0.1"));
    assert.ok(udp.getCaBeacon("192.0.2.10:" + context.getEnv("EPICS_CA_SERVER_PORT")));
});

test("the search is restarted at most every 5 s, also for the last of many new servers", async t => {
    const ca = await new CaServer().start();
    ca.answerSearch = false;
    const context = await createContext(t, { ca });
    void context.createChannel("A", "ca");
    t.mock.timers.tick(60000);
    await settle();
    ca.searches.length = 0;
    const udp = context.getUdpTransport();
    for (let i = 0; i < 40; i++) {
        udp.messageHandler(pvaBeacon(i + 1), from("192.0.2." + (i + 1)));
        t.mock.timers.tick(100);
    }
    await settle();
    // 0.1, 0.2, 0.4, 0.8, 1.6 and 3.2 s after the first server
    assert.equal(ca.searches.length, 6);
    t.mock.timers.tick(2000);
    await settle();
    // at 5 s, for all others together: 0.1, 0.2, 0.4, 0.8 s later
    assert.equal(ca.searches.length, 10);
});

test("a late or lost beacon does not disconnect a CA server that is alive", async t => {
    const ca = await new CaServer().start();
    const context = await createContext(t, { ca });
    const channel = await connect(t, context, "A", "ca");
    let losses = 0;
    channel.destroySoftCallback = () => { losses++; };
    const udp = context.getUdpTransport();
    let id = 0;
    const beacon = async seconds => {
        // the client also sends echo messages to a quiet server, it must get the replies in time
        for (let left = seconds; left > 0; left -= 4) {
            t.mock.timers.tick(Math.min(left, 4) * 1000);
            await pause(3);
        }
        udp.messageHandler(caBeacon(id++, ca.tcp.port, 0x7f000001), from("127.0.0.1"));
        await pause(3);
    };
    for (const seconds of [15, 15, 15, 15, 19]) await beacon(seconds);
    ca.requests.length = 0;
    await beacon(11);
    await until("the server is not asked", () => ca.requested(CA.ECHO).length === 1);
    await settle();
    t.mock.timers.tick(5100);
    await settle();
    assert.equal(losses, 0);

    // the same with a server that does not reply
    for (const seconds of [10, 15, 15]) await beacon(seconds);
    ca.onRequest = ({ command }) => command === CA.ECHO;
    await beacon(8);
    assert.equal(losses, 0);
    t.mock.timers.tick(5100);
    await until("the dead server stays connected", () => losses === 1);
});
