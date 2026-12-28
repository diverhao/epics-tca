import { GlobalMethods, isIPaddr } from "./GlobalMethods";

/**
 * All environment variables that can be set, with their default values. The type of the default is the type of the variable.
 */
const environmentDefaults = {
    // epics channel access environment, defined in https://epics.anl.gov/base/R3-14/12-docs/CAref.html
    // and https://caproto.github.io/caproto/v1.1.1/environment_variables.html
    EPICS_CA_ADDR_LIST: ["localhost"],
    EPICS_CA_AUTO_ADDR_LIST: "Yes",
    EPICS_CA_NAME_SERVERS: [] as string[], // not used
    EPICS_CA_CONN_TMO: 30, // if it is set, send an ECHO to a server that was silent for this time, see TCPTransport.startWatchdog()
    EPICS_CA_BEACON_PERIOD: 15, // used by server, the client should see a beacon from server at this rate
    EPICS_CA_REPEATER_PORT: 5065, // CA repeater listens to this port for server beacon
    EPICS_CA_SERVER_PORT: 5064, // (1) client sends channel search to this port via UDP, (2) it is IOC's default TCP port, if it is used, IOC will choose a random port
    EPICS_CA_MAX_ARRAY_BYTES: 16384, // not used
    EPICS_CA_MAX_SEARCH_PERIOD: 300, // name search plateau rate
    EPICS_TS_MIN_WEST: 360, // not used
    // epics pv access environment, see https://epics-base.github.io/pvxs/netconfig.html
    EPICS_PVA_ADDR_LIST: ["localhost"],
    EPICS_PVA_AUTO_ADDR_LIST: "Yes",
    EPICS_PVA_SERVER_PORT: 5075, // default TCP port for server, not used
    EPICS_PVA_BROADCAST_PORT: 5076, // (1) server beacon is sent to this port on client, (2) channel search from client is sent to this port on IOC
    EPICS_PVA_CONN_TMO: 40, // the client and the server close a connection that was silent for this time
    EPICS_PVA_NAME_SERVERS: [] as string[], // not used
    EPICS_PVA_BEACON_PERIOD: 15, // not used
    // custom epics-related environments in epics-tca
    EPICS_CA_MIN_SEARCH_PERIOD: 0.1, // second, counter part of EPICS_CA_MAX_SEARCH_PERIOD
    EPICS_CA_GET_TIMEOUT_DEFAULT: 2, // second, not used
    EPICS_CA_SCHEDULING_PRIORITY_DEFAULT: 1,
    EPICS_CA_TCP_RE_SEARCH_CHAN_TIMESPAN: 2, // not used
    EPICS_CA_TCP_RE_SEARCH_CHAN_TIMEOUT: 0.2, // not used
    EPICS_CA_REPEATER_REGISTER_TIMEOUT: 1, // send CA_REPEATER_REGISTER every second until succeed
    EPICS_CA_TCP_INACTIVE_TIMEOUT: 30, // not used, any received data proves that the connection is alive
    EPICS_CA_BEACON_TIMEOUT: 30, // > twice of EPICS_CA_BEACON_PERIOD, if no message from this beacon, destroy the Beacon object, purely for resource saving, no effect on network
    EPICS_CA_MAX_UDP_BUFFER: 1024, // UDP channel search packet size limit
    EPICS_CA_REPEATER_CLIENT_CHECK_TIME: 20, // 20 seconds, used by CA repeater to check if the clients are alive, if not, recycle the resource
    EPICS_CA_REPEATER_THREAD_CHECK_TIME: 20, // 20 seconds, used by client to check if the CA repeater is alive, if not, (re)start it
    EPICS_PVA_MIN_SEARCH_PERIOD: 0.225, // 0.225 s, minimum PVA channel search period, doubled each time
    EPICS_PVA_MAX_SEARCH_PERIOD: 30, // 30 s, maximum PVA channel search period
};

type type_environment = typeof environmentDefaults;
export type type_environment_name = keyof type_environment;
type type_environment_value = type_environment[type_environment_name];
type type_environment_source = "user" | "os" | "default";

const environmentNames = Object.keys(environmentDefaults) as type_environment_name[];

// "DO NOT SET" stands for a variable that is not defined, for example in a profile of TDM. Older ones have a typing mistake in it.
// In an address list it is converted to an invalid address.
const isNotSet = (text: string) => /^do no(t set| tuse)$/i.test(text.trim());
const NOT_SET_ADDRESS = "0.0.0.0.0";

/**
 * Allowed numbers. A number below "raiseTo" is not an error, it is replaced by this limit.
 */
type type_number_rule = { min: number, max?: number, isInteger?: boolean, raiseTo?: number };

const portRule: type_number_rule = { min: 5001, max: 65535, isInteger: true };
// PVXS accepts any port
const pvaPortRule: type_number_rule = { min: 1, max: 65535, isInteger: true };
const periodRule: type_number_rule = { min: 0.05, max: 60 };

const numberRules: Partial<Record<type_environment_name, type_number_rule>> = {
    EPICS_CA_CONN_TMO: { min: 0.1 },
    EPICS_CA_BEACON_PERIOD: { min: 0.1 },
    EPICS_PVA_BEACON_PERIOD: { min: 0.1 },
    // the lower limit of PVXS (config.cpp, enforceTimeout)
    EPICS_PVA_CONN_TMO: { min: 0.001, raiseTo: 2 },
    EPICS_CA_REPEATER_PORT: portRule,
    EPICS_CA_SERVER_PORT: portRule,
    EPICS_PVA_SERVER_PORT: pvaPortRule,
    EPICS_PVA_BROADCAST_PORT: pvaPortRule,
    EPICS_CA_MAX_ARRAY_BYTES: { min: 1, isInteger: true },
    // the lower limit of libca (udpiiu.cpp, getMaxPeriod)
    EPICS_CA_MAX_SEARCH_PERIOD: { min: 0, raiseTo: 60 },
    EPICS_PVA_MAX_SEARCH_PERIOD: { min: 1 },
    EPICS_TS_MIN_WEST: { min: -720, max: 720, isInteger: true },
    EPICS_CA_MIN_SEARCH_PERIOD: periodRule,
    EPICS_CA_GET_TIMEOUT_DEFAULT: periodRule,
    EPICS_CA_TCP_RE_SEARCH_CHAN_TIMESPAN: periodRule,
    EPICS_CA_TCP_RE_SEARCH_CHAN_TIMEOUT: periodRule,
    EPICS_CA_REPEATER_REGISTER_TIMEOUT: periodRule,
    EPICS_CA_TCP_INACTIVE_TIMEOUT: periodRule,
    EPICS_CA_BEACON_TIMEOUT: periodRule,
    EPICS_CA_REPEATER_CLIENT_CHECK_TIME: periodRule,
    EPICS_CA_REPEATER_THREAD_CHECK_TIME: periodRule,
    EPICS_PVA_MIN_SEARCH_PERIOD: periodRule,
    // CA_PROTO_PRIORITY_MAX in caProto.h, a server closes the connection when the number is larger
    EPICS_CA_SCHEDULING_PRIORITY_DEFAULT: { min: 0, max: 99, isInteger: true },
    EPICS_CA_MAX_UDP_BUFFER: { min: 1024, max: 2048, isInteger: true },
};

/**
 * @throws when the text is not an allowed number
 */
function parseNumber(name: type_environment_name, text: string): number {
    const { min, max, isInteger = false, raiseTo = min } = numberRules[name] ?? { min: 0 };
    // libca ignores a text after the number, PVXS refuses it
    const value = name.startsWith("EPICS_PVA_") ? Number(text) : parseFloat(text);
    if (!Number.isFinite(value) || value < min || (max !== undefined && value > max) || (isInteger && !Number.isInteger(value))) {
        throw new Error(`it must be ${isInteger ? "an integer" : "a number"} ${max === undefined ? `of at least ${min}` : `from ${min} to ${max}`}`);
    }
    if (value < raiseTo) {
        GlobalMethods.errorLog(`${name}: ${text} is too small, it is set to ${raiseTo}`);
        return raiseTo;
    }
    return value;
}

/**
 * Host names are labels of letters, digits, - and _ with dots in between. If the last label is a number, it is a wrong IP address.
 */
const isHostName = (text: string) => /^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})*\.?$/i.test(text) && !/(^|\.)\d+\.?$/.test(text);

/**
 * Read an address: IP address or host name, optionally with a port, e.g. 10.0.0.255, ioc1.site.org or 10.0.0.1:5066
 * 
 * @returns undefined if it is not valid
 */
function parseAddress(text: string): string | undefined {
    const [host, port, ...rest] = text.split(":");
    if (rest.length > 0 || (port !== undefined && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535))) {
        return undefined;
    }
    // 010.0.0.1 is a decimal number for EPICS, but the system reads it as an octal one
    const ipAddress = host.split(".").map(part => part.replace(/^0+(?=\d)/, "")).join(".");
    const validHost = isIPaddr(ipAddress) ? ipAddress : isHostName(host) ? host : undefined;
    return validHost !== undefined && port !== undefined ? `${validHost}:${port}` : validHost;
}

/**
 * Read a list of addresses that are separated by spaces or commas. An invalid one is left out and reported, the others are used,
 * as in libca (iocinf.cpp, addAddrToChannelAccessAddressList).
 * 
 * @returns undefined if there is no valid address in a list that is not empty
 */
function parseAddressList(name: type_environment_name, text: string): string[] | undefined {
    const result = new Set<string>();
    const entries = text.split(/[\s,]+/).filter(entry => entry !== "");
    for (const entry of entries) {
        const address = parseAddress(entry);
        if (address !== undefined) {
            result.add(address);
        } else if (entry !== NOT_SET_ADDRESS) {
            GlobalMethods.errorLog(`${name}: "${entry}" is not a valid IP address or host name, it is ignored`);
        }
    }
    return result.size > 0 || entries.length === 0 ? [...result] : undefined;
}

/**
 * Environment variables on 3 levels, from low to high: default -- OS -- user
 * 
 * If the environment variable is not defined on a level, or its value is illegal, e.g. EPICS_CA_CONN_TMO = "abcd", then the 
 * value of the next lower level is used. An illegal value is reported.
 */
export class Environment {
    private readonly envOs: Partial<type_environment>;
    private readonly envUser: Partial<type_environment>;
    // the final environment variables from all levels
    private readonly env: type_environment;

    private static tempInstance: Environment | undefined;

    /**
     * An Environment without user-defined values, for showing the values of the other levels
     */
    static getTempInstance(): Environment {
        return Environment.tempInstance ??= new Environment();
    }

    /**
     * @param {Record<string, string>} userEnv The user defined environment. Note the array type must be like "123, 456" or
     *                                         "abc, def", without square brackets
     */
    constructor(userEnv: Record<string, string> = {}) {
        this.envUser = this.readEnv(userEnv);
        this.envOs = this.readEnv(process.env);
        this.env = { ...environmentDefaults, ...this.envOs, ...this.envUser };
    }

    private readEnv(raw: Record<string, string | undefined>): Partial<type_environment> {
        const result: Partial<Record<type_environment_name, type_environment_value>> = {};
        for (const name of environmentNames) {
            const text = raw[name];
            if (typeof text !== "string" || isNotSet(text)) {
                continue;
            }
            try {
                const value = this.parseValue(name, text);
                if (value !== undefined) {
                    result[name] = value;
                }
            } catch (e) {
                GlobalMethods.errorLog(`${name}: the value "${text}" is ignored, ${(e as Error).message}`);
            }
        }
        return result as Partial<type_environment>;
    }

    /**
     * Convert the text to the type of this variable, e.g. "5064" to 5064, "A, B, C" to ["A", "B", "C"]
     * 
     * @throws when the value is not allowed
     */
    private parseValue(name: type_environment_name, text: string): type_environment_value | undefined {
        const defaultValue = environmentDefaults[name];
        if (Array.isArray(defaultValue)) {
            return parseAddressList(name, text);
        }
        if (text.trim() === "") {
            return undefined;
        }
        if (typeof defaultValue === "number") {
            return parseNumber(name, text);
        }
        const answer = text.trim();
        // as in PVXS (config.cpp, parse_bool)
        if (name === "EPICS_PVA_AUTO_ADDR_LIST" && /^[01]$/.test(answer)) {
            return answer === "1" ? "Yes" : "No";
        }
        if (!/^(yes|no)$/i.test(answer)) {
            throw new Error("it must be Yes or No");
        }
        return name === "EPICS_CA_AUTO_ADDR_LIST" ? answer.charAt(0).toUpperCase() + answer.slice(1).toLowerCase() : answer;
    }

    // ------------------------- getters ----------------------------

    /**
     * Get the value of one variable, or all of them
     */
    getEnv(): type_environment;
    getEnv<Name extends type_environment_name>(name: Name): type_environment[Name];
    getEnv(name?: type_environment_name) {
        return name === undefined ? this.env : this.env[name];
    }

    /**
     * Get the level where the value of one variable, or of each variable, comes from
     */
    getEnvSource(): Record<type_environment_name, type_environment_source>;
    getEnvSource(name: type_environment_name): type_environment_source;
    getEnvSource(name?: type_environment_name) {
        const source = (variable: type_environment_name): type_environment_source =>
            this.envUser[variable] !== undefined ? "user" : this.envOs[variable] !== undefined ? "os" : "default";
        return name === undefined ? Object.fromEntries(environmentNames.map(variable => [variable, source(variable)])) : source(name);
    }

    getEnvDefault(): Partial<type_environment> {
        return environmentDefaults;
    }

    getEnvOs(): Partial<type_environment> {
        return this.envOs;
    }

    getEnvUser(): Partial<type_environment> {
        return this.envUser;
    }
}
