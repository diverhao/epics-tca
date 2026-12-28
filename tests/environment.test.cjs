// EPICS_* settings from the profile and from the operating system
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { tca } = require("./support/epics-servers.cjs");
const { Environment, GlobalMethods } = tca;

/** The value of a setting, the level where it comes from, and the number of reported problems. */
function read(t, name, user, os) {
    const saved = process.env[name];
    if (os === undefined) delete process.env[name];
    else process.env[name] = os;
    const report = t.mock.method(GlobalMethods, "errorLog", () => {});
    try {
        const environment = new Environment(user === undefined ? {} : { [name]: user });
        return [environment.getEnv(name), environment.getEnvSource(name), report.mock.callCount()];
    } finally {
        report.mock.restore();
        if (saved === undefined) delete process.env[name];
        else process.env[name] = saved;
    }
}

test("address lists accept host names and ports, and one wrong entry does not discard the others", t => {
    for (const name of ["EPICS_CA_ADDR_LIST", "EPICS_PVA_ADDR_LIST"]) {
        for (const [text, expected, problems = 0] of [
            ["10.0.0.255", ["10.0.0.255"]],
            ["10.0.0.1:5066, 10.0.0.2  10.0.0.1:5066", ["10.0.0.1:5066", "10.0.0.2"]],
            ["gw.site.org ioc1.tlb1.psi.ch:5070 ioc_1 ics-srv.sns-1.gov cs localhost", ["gw.site.org", "ioc1.tlb1.psi.ch:5070", "ioc_1", "ics-srv.sns-1.gov", "cs", "localhost"]],
            // EPICS reads this as a decimal number, the system as an octal one
            ["010.0.012.1:5066", ["10.0.12.1:5066"]],
            ["10.0.0.1 1.2.3.4.5 256.1.1.1 [10.0.0.2] 10.0.0.3; 10.0.0.4:0 10.0.0.5:70000 10.0.0.6:x a..b", ["10.0.0.1"], 8],
            ["", []],
        ]) {
            assert.deepEqual(read(t, name, text), [expected, "user", problems], text);
            assert.deepEqual(read(t, name, undefined, text), [expected, "os", problems], text);
        }
    }
});

test("a setting without a valid value uses the next level", t => {
    const list = "EPICS_CA_ADDR_LIST";
    // the profile sends 0.0.0.0.0 for DO NOT SET
    for (const notSet of ["0.0.0.0.0", "DO NOT SET"]) {
        assert.deepEqual(read(t, list, notSet, "10.0.0.1"), [["10.0.0.1"], "os", 0]);
        assert.deepEqual(read(t, list, notSet), [["localhost"], "default", 0]);
    }
    assert.deepEqual(read(t, list, "1.2.3", "10.0.0.1"), [["10.0.0.1"], "os", 1]);
    for (const notSet of ["DO NOT SET", "DO NO TUSE", "", " "]) {
        assert.deepEqual(read(t, "EPICS_CA_SERVER_PORT", notSet), [5064, "default", 0]);
    }
    assert.deepEqual(read(t, "EPICS_CA_SERVER_PORT", "abc", "6000"), [6000, "os", 1]);
    assert.deepEqual(read(t, "EPICS_CA_AUTO_ADDR_LIST", "maybe", "NO"), ["No", "os", 1]);
});

test("numbers outside of the limits of EPICS are refused or replaced by the limit", t => {
    for (const [name, text, expected, problems = 0] of [
        ["EPICS_CA_MAX_SEARCH_PERIOD", "59.5", 60, 1],
        ["EPICS_CA_MAX_SEARCH_PERIOD", "60.5", 60.5],
        ["EPICS_PVA_MAX_SEARCH_PERIOD", "15", 15],
        ["EPICS_PVA_MAX_SEARCH_PERIOD", "0.5", 30, 1],
        ["EPICS_PVA_CONN_TMO", "1", 2, 1],
        ["EPICS_PVA_CONN_TMO", "0", 40, 1],
        ["EPICS_PVA_CONN_TMO", "Infinity", 40, 1],
        ["EPICS_CA_SCHEDULING_PRIORITY_DEFAULT", "99", 99],
        // a CA server closes the connection for this one
        ["EPICS_CA_SCHEDULING_PRIORITY_DEFAULT", "100", 1, 1],
        ["EPICS_CA_REPEATER_PORT", "5000", 5065, 1],
        ["EPICS_CA_REPEATER_PORT", "5065.5", 5065, 1],
        ["EPICS_CA_MAX_UDP_BUFFER", "1400", 1400],
        ["EPICS_CA_SERVER_PORT", "4000", 5064, 1],
        // PVXS accepts any port and refuses a text after the number
        ["EPICS_PVA_BROADCAST_PORT", "4000", 4000],
        ["EPICS_PVA_BROADCAST_PORT", " 5086 ", 5086],
        ["EPICS_PVA_BROADCAST_PORT", "5086junk", 5076, 1],
        ["EPICS_PVA_BROADCAST_PORT", "0", 5076, 1],
        ["EPICS_PVA_BROADCAST_PORT", "65536", 5076, 1],
        ["EPICS_PVA_CONN_TMO", "20 s", 40, 1],
        ["EPICS_PVA_AUTO_ADDR_LIST", "0", "No"],
        ["EPICS_PVA_AUTO_ADDR_LIST", "1", "Yes"],
        ["EPICS_PVA_AUTO_ADDR_LIST", "2", "Yes", 1],
        ["EPICS_CA_AUTO_ADDR_LIST", "0", "Yes", 1],
    ]) {
        const [value, , reported] = read(t, name, text);
        assert.deepEqual([value, reported], [expected, problems], name + "=" + text);
    }
});

test("each context has its own settings", () => {
    const first = new Environment({ EPICS_CA_SERVER_PORT: "6001" });
    const second = new Environment({ EPICS_CA_SERVER_PORT: "6002" });
    assert.deepEqual([first.getEnv("EPICS_CA_SERVER_PORT"), second.getEnv("EPICS_CA_SERVER_PORT")], [6001, 6002]);
    assert.deepEqual(Object.keys(second.getEnv()), Object.keys(second.getEnvSource()));
    assert.deepEqual(second.getEnvUser(), { EPICS_CA_SERVER_PORT: 6002 });
});
