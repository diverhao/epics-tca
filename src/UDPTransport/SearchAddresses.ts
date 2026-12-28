import { promises as dns } from "dns";
import { networkInterfaces } from "os";

import { GlobalMethods, isIPaddr } from "../Global/GlobalMethods";
import { Timeouts } from "../Timeouts/Timeouts";

// port, and IP address or host name
export type type_search_address = [number, string];

export type type_destination = {
    port: number;
    ipAddress: string;
    // the message is received by one computer: it is not a broadcast or multicast address
    isUnicast: boolean;
    // the last message could not be sent
    hasFailed: boolean;
};

// Seconds until a host name that is not found is tried again.
const LOOKUP_RETRY_PERIOD = 60;

// Seconds between two looks at the networks of this computer.
const NETWORK_CHECK_PERIOD = 10;

/** @returns nothing if the operating system cannot tell it, e.g. because too many files are open */
function getNetworkInterfaces() {
    try {
        return Object.values(networkInterfaces()).flatMap(addresses => addresses ?? []);
    } catch (e) {
        GlobalMethods.debugLog("Cannot get the networks of this computer.", e);
        return [];
    }
}

/**
 * Broadcast addresses of the IPv4 networks of this computer
 * 
 * @param {boolean} onlyReal Leave out the interfaces without a MAC address, e.g. the loopback interface
 */
function getBroadcastAddresses(onlyReal: boolean): string[] {
    const result = new Set<string>();
    for (const { address, netmask, mac } of getNetworkInterfaces()) {
        if (isIPaddr(address) && !(onlyReal && mac === "00:00:00:00:00:00")) {
            const mask = netmask.split(".").map(Number);
            result.add(address.split(".").map((part, index) => (~mask[index] & 0xff) | Number(part)).join("."));
        }
    }
    return [...result];
}

/**
 * The UDP addresses where the PVs of one protocol are searched.
 * 
 * The IP addresses of host names are looked up once, as libca does, and not again for each search message. The networks
 * of this computer are checked again and again: one may come up late, or change while the program runs.
 */
export class SearchAddresses {
    private listedAddresses: type_search_address[];
    // in the networks of this computer, empty if we do not search there
    private broadcastAddresses: string[] = [];
    private addresses: type_search_address[] = [];
    private destinations: type_destination[] = [];
    private readonly ipAddresses: Map<string, string> = new Map([["localhost", "127.0.0.1"]]);
    private readonly unknownHosts: Set<string> = new Set();
    private readonly reportedHosts: Set<string> = new Set();
    private readonly timeouts: Timeouts = new Timeouts();

    /**
     * @param {string[]} addressList IP addresses or host names, optionally with a port, from EPICS_CA_ADDR_LIST or EPICS_PVA_ADDR_LIST
     * 
     * @param {boolean} useBroadcasts Search also in the networks of this computer
     * 
     * @param {number} defaultPort Port for the addresses that do not have one
     * 
     * @param {() => void} onNewDestination The IP address of a host name is found, or the networks of this computer have
     *                                      changed: the PVs were not searched there until now
     */
    constructor(addressList: string[], useBroadcasts: boolean, private readonly defaultPort: number, private readonly onNewDestination: () => void) {
        this.listedAddresses = addressList.map(address => {
            const [host, port] = address.split(":");
            return [port === undefined ? defaultPort : Number(port), host];
        });
        if (useBroadcasts) {
            const broadcastAddresses = getBroadcastAddresses(true);
            this.broadcastAddresses = broadcastAddresses.length > 0 ? broadcastAddresses : ["255.255.255.255"];
        }
        this.updateAddresses();
    }

    getAddresses(): type_search_address[] {
        return this.addresses;
    }

    /**
     * Search only at these addresses, not in the networks of this computer.
     */
    setAddresses(addresses: type_search_address[]) {
        this.listedAddresses = addresses;
        this.broadcastAddresses = [];
        this.updateAddresses();
    }

    /**
     * Get the addresses whose IP address is known. The others are looked up again after a while.
     */
    getDestinations(): type_destination[] {
        if (this.broadcastAddresses.length > 0 && !this.timeouts.isRunning("NETWORK_PAUSE")) {
            this.timeouts.start("NETWORK_PAUSE", NETWORK_CHECK_PERIOD, () => { });
            this.checkNetworks();
        }
        if (this.unknownHosts.size > 0 && !this.timeouts.isRunning("LOOKUP_PAUSE")) {
            this.timeouts.start("LOOKUP_PAUSE", LOOKUP_RETRY_PERIOD, () => { });
            for (const host of this.unknownHosts) {
                void this.lookUp(host);
            }
        }
        return this.destinations;
    }

    destroy() {
        this.timeouts.clearAll();
    }

    /**
     * Without any network, e.g. when the cable is out or the computer wakes up, the last addresses are still the best guess.
     */
    private checkNetworks() {
        const present = getBroadcastAddresses(true);
        const isSame = present.length === this.broadcastAddresses.length && present.every(address => this.broadcastAddresses.includes(address));
        if (present.length === 0 || isSame) {
            return;
        }
        GlobalMethods.infoLog(`The networks of this computer have changed, search PVs on ${present.join(", ")}`);
        this.broadcastAddresses = present;
        this.updateAddresses();
        this.onNewDestination();
    }

    private updateAddresses() {
        const broadcasts = this.broadcastAddresses.map((address): type_search_address => [this.defaultPort, address]);
        const unique = new Map([...this.listedAddresses, ...broadcasts].map(address => [address.join(), address]));
        this.addresses = [...unique.values()];
        this.updateDestinations();
    }

    private updateDestinations() {
        const broadcastAddresses = new Set(["255.255.255.255", ...this.broadcastAddresses, ...getBroadcastAddresses(false)]);
        const destinations = new Map<string, type_destination>();
        this.unknownHosts.clear();
        for (const [port, host] of this.addresses) {
            const ipAddress = isIPaddr(host) ? host : this.ipAddresses.get(host);
            if (ipAddress === undefined) {
                this.unknownHosts.add(host);
                continue;
            }
            const firstByte = parseInt(ipAddress);
            const isMulticast = firstByte >= 224 && firstByte <= 239;
            destinations.set(`${ipAddress}:${port}`, {
                port: port,
                ipAddress: ipAddress,
                isUnicast: !isMulticast && !broadcastAddresses.has(ipAddress),
                hasFailed: false,
            });
        }
        this.destinations = [...destinations.values()];
    }

    private async lookUp(host: string) {
        try {
            const { address } = await dns.lookup(host, { family: 4 });
            this.ipAddresses.set(host, address);
            this.updateDestinations();
            this.onNewDestination();
        } catch (e) {
            if (!this.reportedHosts.has(host)) {
                this.reportedHosts.add(host);
                GlobalMethods.errorLog(`PVs are not searched on ${host}, its IP address is not found. Try again every ${LOOKUP_RETRY_PERIOD} s. ${e}`);
            }
        }
    }
}
