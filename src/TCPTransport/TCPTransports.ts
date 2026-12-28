import type { TCPTransport } from "./TCPTransport";
import type { type_network_stats } from "../NetworkStats/NetworkStats";

// All in second. See TCPTransports.obtainReconnectDelay()
const MIN_WORKING_TIME = 5;
const MIN_RECONNECT_DELAY = 0.5;
const MAX_RECONNECT_DELAY = 10;
const FAILURE_MEMORY_TIME = 60;

/**
 * Registry for all TCPTransport objects.
 */
export class TCPTransports {
    // key is TCPTransport.getKey(): address, port and scheduling priority of the server
    private readonly tcpTransports: Record<string, TCPTransport> = {};
    // servers whose last connections failed: the present delay in second, and the time when it is over
    private readonly failures: Map<string, { delay: number, retryTime: number }> = new Map();

    addTcpTransport(tcpTransport: TCPTransport) {
        this.tcpTransports[tcpTransport.getKey()] = tcpTransport;
    }

    removeTcpTransport(tcpTransport: TCPTransport) {
        delete this.tcpTransports[tcpTransport.getKey()];
    }

    /**
     * Get the time, in second, that the channels of a lost connection wait before they are searched again.
     * 
     * A connection that has worked is replaced immediately. A server that refuses the connection, or closes it shortly 
     * after it was made, answers the next search, too. Without a growing delay all of its channels would try again several 
     * times per second, which keeps an overloaded server from recovering.
     * 
     * The channels of a server are not found all at the same time, so there may be several failed connections in a row. They 
     * count as one failure, and all channels are searched again at the same time.
     * 
     * @param {string} server server address and port
     * @param {number} workingTime time in second since the handshake with the server was finished, 0 if it was not
     */
    obtainReconnectDelay(server: string, workingTime: number): number {
        if (workingTime > MIN_WORKING_TIME) {
            this.failures.delete(server);
            return 0;
        }

        const now = Date.now();
        for (const [key, { retryTime }] of this.failures) {
            if (now - retryTime > FAILURE_MEMORY_TIME * 1000) {
                this.failures.delete(key);
            }
        }
        const lastFailure = this.failures.get(server);
        if (lastFailure !== undefined && now < lastFailure.retryTime) {
            return Math.min(MAX_RECONNECT_DELAY, (lastFailure.retryTime - now) / 1000);
        }
        const delay = lastFailure === undefined ? MIN_RECONNECT_DELAY : Math.min(MAX_RECONNECT_DELAY, lastFailure.delay * 2);
        this.failures.set(server, { delay: delay, retryTime: now + delay * 1000 });
        return delay;
    }

    // -------------------------- getters ---------------------------

    getTCPTransport(key: string): TCPTransport | undefined {
        return this.tcpTransports[key];
    }

    /**
     * Get all TCPTransport objects of a server, one for each scheduling priority.
     * 
     * @param {string} server server address and port, e.g. 10.0.0.1:5064
     */
    getTCPTransportsByAddressAndPort(server: string): TCPTransport[] {
        return Object.values(this.tcpTransports).filter(tcpTransport => tcpTransport.getKey().startsWith(`${server}:`));
    }

    getTcpTransports(): Readonly<Record<string, TCPTransport>> {
        return this.tcpTransports;
    }

    getNetworkStats(): Record<string, type_network_stats> {
        return Object.fromEntries(Object.entries(this.tcpTransports).map(([key, tcpTransport]) => [key, tcpTransport.getNetworkStats()]));
    }

    // ----------------------- destroy ------------------------------

    /**
     * Destroy hard this TCPTransports.
     * 
     * There is no destroySoft for the TCPTransports, it always comes with Context, whose 
     * destroy type is only destroyHard.
     */
    destroyHard() {
        for (const tcpTransport of Object.values(this.tcpTransports)) {
            tcpTransport.destroyHard();
        }
    }
}
