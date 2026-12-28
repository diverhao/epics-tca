export type type_network_stats = {
    // # of packets
    packetsReceivedInLastSecond: number,
    packetsSentInLastSecond: number,
    // # of bytes
    bytesReceivedInLastSecond: number,
    bytesSentInLastSecond: number,
    // # of Channel Access or PV Access messages, each packet may contain multiple of them
    caMessagesReceivedInLastSecond: number,
    caMessagesSentInLastSecond: number,
    // start time
    startTime: number,
    // end time
    endTime: number,
};

const createCounters = () => ({
    packetsReceivedInLastSecond: 0,
    bytesReceivedInLastSecond: 0,
    caMessagesReceivedInLastSecond: 0,
    packetsSentInLastSecond: 0,
    bytesSentInLastSecond: 0,
    caMessagesSentInLastSecond: 0,
});

/**
 * Traffic of one TCP connection, or of the UDP sockets, in the last second
 */
export class NetworkStats {
    private counters = createCounters();
    private lastSecond: type_network_stats = { ...createCounters(), startTime: 0, endTime: 0 };

    countReceived(bytes: number, messages: number) {
        this.counters.packetsReceivedInLastSecond++;
        this.counters.bytesReceivedInLastSecond += bytes;
        this.counters.caMessagesReceivedInLastSecond += messages;
    }

    countSent(bytes: number, messages: number) {
        this.counters.packetsSentInLastSecond++;
        this.counters.bytesSentInLastSecond += bytes;
        this.counters.caMessagesSentInLastSecond += messages;
    }

    /**
     * Start a new second.
     */
    update() {
        this.lastSecond = { ...this.counters, startTime: this.lastSecond.endTime, endTime: Date.now() };
        this.counters = createCounters();
    }

    getLastSecond(): type_network_stats {
        return this.lastSecond;
    }
}
