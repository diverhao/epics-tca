import type { Channel } from "../Channel/Channel";

type type_io = {
    channel: Channel;
    decode: (reply: any) => any;
    resolve: (result: any) => void;
    reject: (reason: any) => void;
    timer: NodeJS.Timeout | undefined;
};

/**
 * The read and write requests of a Context that wait for the reply of a server.
 * 
 * The ID of a request is sent to the server and comes back in its reply. It is unique in the whole Context, 
 * also among the subscriptions of the channel monitors, which take their IDs from here.
 */
export class ReadWriteIos {
    private readonly ios: Map<number, type_io> = new Map();
    // a lost or closed channel ends its own requests without looking at those of all other channels
    private readonly idsByChannel: Map<Channel, Set<number>> = new Map();
    private recentId: number = -1;

    /**
     * Generate an ID, 4 bytes.
     * 
     * There are 4,294,967,295 of them. With 100 requests per second they last for 1.36 years, then the old ones are used again.
     */
    obtainAnId(): number {
        const id = this.recentId + 1 >= 0xffffffff ? 0 : this.recentId + 1;
        this.rejectIo(id, `Used up IO IDs, ${id} is rejected for a new IO`);
        this.recentId = id;
        return id;
    }

    /**
     * Send a request and wait for its reply.
     * 
     * @param {(id: number) => void} send Send the message with this ID to the server
     * 
     * @param {number | undefined} timeout Time to wait for the reply in second, undefined means forever
     * 
     * @param {number} id A PVA operation consists of two requests with the same ID. Provide it for the second one.
     *
     * @param {(reply: any) => any} decode Convert the reply before the next message of the server is handled. A PVA value may
     *                                     define a type that the next message refers to, and a newer value of a CA channel
     *                                     must not be replaced by this one.
     *
     * @throws when the message cannot be sent, the server refuses the request or does not reply in time, the reply cannot be
     *         decoded, or the channel is lost
     */
    request(
        channel: Channel,
        send: (id: number) => void,
        timeout: number | undefined,
        id: number = this.obtainAnId(),
        decode: (reply: any) => any = reply => reply,
    ): Promise<any> {
        this.rejectIo(id, `IO ID ${id} is used for a new request`);
        const { promise: reply, resolve, reject } = Promise.withResolvers<any>();
        const timer = timeout === undefined ? undefined : setTimeout(() => this.rejectIo(id, "timeout"), timeout * 1000);
        this.ios.set(id, { channel, decode, resolve, reject, timer });
        const ids = this.idsByChannel.get(channel) ?? new Set();
        this.idsByChannel.set(channel, ids.add(id));
        try {
            send(id);
        } catch (e) {
            this.rejectIo(id, e);
        }
        return reply;
    }

    resolveIo(id: number, reply: any) {
        const io = this.remove(id);
        try {
            io?.resolve(io.decode(reply));
        } catch (e) {
            io?.reject(e);
        }
    }

    rejectIo(id: number, reason: any) {
        this.remove(id)?.reject(reason);
    }

    rejectChannelIos(channel: Channel) {
        for (const id of this.idsByChannel.get(channel) ?? []) {
            this.rejectIo(id, `All read/write IOs are rejected for channel ${channel.getName()}`);
        }
    }

    rejectAllIos(reason: any) {
        for (const id of this.ios.keys()) {
            this.rejectIo(id, reason);
        }
    }

    /** IDs of the requests that wait for a reply */
    getPendingIds(): number[] {
        return [...this.ios.keys()];
    }

    private remove(id: number): type_io | undefined {
        const io = this.ios.get(id);
        if (io === undefined) {
            return undefined;
        }
        this.ios.delete(id);
        clearTimeout(io.timer);
        const ids = this.idsByChannel.get(io.channel);
        ids?.delete(id);
        if (ids?.size === 0) {
            this.idsByChannel.delete(io.channel);
        }
        return io;
    }
}
