import { Buffer } from "buffer";

import { type Channel, Channel_DBR_TYPES, Channel_STATES, ChannelMonitor_MASKS } from "./Channel";
import { CA_COMMANDS, PVA_COMMANDS } from "../Global/Constants";
import { generateCAHeader, GlobalMethods } from "../Global/GlobalMethods";
import { Promises } from "../Promises/Promises";
import { PvRequest } from "../PvaData/PvRequest";

export enum ChannelMonitor_STATES {
    NOT_INITIALIZED, // initial state
    SUBSCRIBING, // subscribing
    SUBSCRIBED, // subscribed
    DESTROYED, // hard destroyed
    FAILED, // soft destroyed
}

// Subcommands of PVA_PROTO_CHANNEL_MONITOR
const PVA_MONITOR_INIT = 0x08;
const PVA_MONITOR_START = 0x44;

// Seconds until a subscription that the server has refused after a reconnection is requested again
const REFUSED_SUBSCRIPTION_DELAY = 10;

/**
 * Subscription of a channel. It is subscribed again whenever the channel is connected again.
 */
export class ChannelMonitor {
    private readonly channel: Channel;
    private readonly subscriptionId: number;
    private readonly listener: ((monitor: ChannelMonitor) => void) | undefined;
    private state: ChannelMonitor_STATES = ChannelMonitor_STATES.NOT_INITIALIZED;
    private readonly promises: Promises = new Promises();
    private retryTimer: NodeJS.Timeout | undefined = undefined;

    // ca
    // desired DBR type for monitoring
    private dbrType: Channel_DBR_TYPES;
    // desired number of values to get from IOC
    private valueCount: number;
    // the complete array is wanted, not only its first elements
    private readonly hasAllValues: boolean;
    private readonly mask: ChannelMonitor_MASKS;

    // pva
    private readonly pvRequest: string;
    private pvaType: any = undefined;
    private pvaData: any = undefined;
    private overrunType: any = undefined;

    /**
     * @param {string} pvRequest Only for PVA
     * 
     * @param {Channel_DBR_TYPES} dbrType Only for CA, same for valueCount and mask
     */
    constructor(
        channel: Channel,
        subscriptionId: number,
        dbrType: Channel_DBR_TYPES,
        pvRequest: string,
        valueCount: number,
        listener: ((monitor: ChannelMonitor) => void) | undefined,
        mask: ChannelMonitor_MASKS = ChannelMonitor_MASKS.DBE_VALUE | ChannelMonitor_MASKS.DBE_ALARM,
    ) {
        // it is often given to a timer or an event without its object
        this.destroyHard = this.destroyHard.bind(this);
        this.channel = channel;
        this.subscriptionId = subscriptionId;
        this.dbrType = dbrType;
        this.pvRequest = pvRequest;
        this.valueCount = valueCount;
        this.hasAllValues = valueCount === 0 || valueCount === channel.getValueCount();
        this.listener = listener;
        this.mask = mask;
    }

    // ------------------------ subscribe ---------------------------

    /**
     * Subscribe the channel. The listener is invoked for each value, also for the first one.
     * 
     * (1) add this monitor to the TCPTransport, which hands over the messages with its subscription ID
     * 
     * (2) CA: send CA_PROTO_EVENT_ADD and wait for the reply with the current value
     *     PVA: send PVA_PROTO_CHANNEL_MONITOR with the INIT subcommand to ask for the data type, then start the monitor and wait
     *     for the first value
     * 
     * @param {number | undefined} timeout Time to wait for each reply in second, undefined means forever
     * 
     * @throws when the server refuses the subscription or does not reply in time, or when the channel is lost or closed meanwhile
     */
    async subscribe(timeout: number | undefined = undefined) {
        // (1)
        this.channel.requireTcpTransport().addMonitor(this);
        this.setState(ChannelMonitor_STATES.SUBSCRIBING);

        // (2)
        if (this.channel.getProtocol() === "ca") {
            const firstValue = this.promises.append("CA_PROTO_EVENT_ADD", true, timeout);
            this.send_CA_PROTO_EVENT_ADD();
            await firstValue;
        } else {
            const type = this.promises.append("PVA_PROTO_CHANNEL_MONITOR_INIT", true, timeout);
            this.send_PVA_PROTO_CHANNEL_MONITOR(PVA_MONITOR_INIT, PvRequest.encodePvRequest(this.pvRequest, this.channel.requireTcpTransport().getEndian()));
            this.pvaType = await type;
            if (this.state !== ChannelMonitor_STATES.SUBSCRIBING) {
                throw new Error("the monitor was destroyed while it was being subscribed");
            }
            const firstValue = this.promises.append("PVA_PROTO_CHANNEL_MONITOR", true, timeout);
            this.send_PVA_PROTO_CHANNEL_MONITOR(PVA_MONITOR_START);
            await firstValue;
        }

        // the channel may be lost right after the first value
        if (this.state === ChannelMonitor_STATES.SUBSCRIBING) {
            this.setState(ChannelMonitor_STATES.SUBSCRIBED);
        }
    }

    /**
     * Subscribe the channel again after it was lost. The ID of the subscription stays the same.
     */
    async resubscribe() {
        // indicating that this monitor was soft destroyed
        if (this.state !== ChannelMonitor_STATES.FAILED) {
            return;
        }
        if (this.channel.getProtocol() === "ca") {
            this.updateDbrTypeAndValueCount();
        } else if (!this.channel.hasPvaField(this.pvRequest)) {
            GlobalMethods.errorLog(`Cannot monitor ${this.channel.getName()}: it does not have the field ${this.pvRequest} any more`);
            return;
        }
        try {
            await this.subscribe();
        } catch (e) {
            GlobalMethods.debugLog(`Subscribing channel monitor ${this.channel.getName()} failed.`, e);
            // keep it for the next connection, the server may accept it then
            if (this.getState() === ChannelMonitor_STATES.SUBSCRIBING) {
                this.destroySoft();
            }
            // The server has refused only this subscription, for example because it is still starting.
            if (this.getState() === ChannelMonitor_STATES.FAILED && this.channel.getState() === Channel_STATES.CREATED) {
                this.resubscribeLater();
            }
        }
    }

    private resubscribeLater() {
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => void this.resubscribe(), REFUSED_SUBSCRIPTION_DELAY * 1000);
    }

    /**
     * Subscribe a PVA channel again after a while, because there are no more updates that can be used. The channel and its
     * other monitors are not affected.
     *
     * The listener finds no data now, and all fields in the first update of the new subscription.
     */
    restart() {
        if (this.state !== ChannelMonitor_STATES.SUBSCRIBING && this.state !== ChannelMonitor_STATES.SUBSCRIBED) {
            return;
        }
        this.destroySoft();
        this.resubscribeLater();
        this.pvaData = undefined;
        this.listener?.(this);
    }

    /**
     * Adapt a CA subscription to the channel after the IOC is restarted. The type or the size of the record may be different.
     * 
     * With the old type the IOC may not be able to convert the value, and with the old size an array is cut.
     */
    private updateDbrTypeAndValueCount() {
        const channel = this.channel;
        // keep the variant, i.e. plain, STS, TIME, GR or CTRL
        const variant = Math.floor(this.dbrType / 7) * 7;
        this.dbrType = variant + channel.getDbrType();

        const newCount = channel.getValueCount();
        if (this.hasAllValues) {
            // CA 4.13+ accepts 0 to request the current number of elements
            this.valueCount = newCount > 1 && channel.getServerCaMinorVersion() >= 13 ? 0 : newCount;
        } else {
            this.valueCount = Math.min(this.valueCount, newCount);
        }
    }

    // ------------------------- senders ----------------------------

    private send_CA_PROTO_EVENT_ADD() {
        const payload = Buffer.alloc(16);
        payload.writeUInt16BE(this.mask, 12);
        const header = generateCAHeader(
            CA_COMMANDS.CA_PROTO_EVENT_ADD, // 0x01
            payload.length,
            this.dbrType, // desired data type
            this.valueCount, // desired data count
            this.channel.getChannelServerID(),
            this.subscriptionId
        );
        this.channel.requireTcpTransport().send(Buffer.concat([header, payload]));
    }

    private send_PVA_PROTO_CHANNEL_MONITOR(subcommand: number, ...payload: Buffer[]) {
        this.channel.sendPvaRequest(PVA_COMMANDS.PVA_PROTO_CHANNEL_MONITOR, this.subscriptionId, Buffer.from([subcommand]), ...payload);
    }

    /**
     * Cancel the monitor subscription by sending CA_PROTO_EVENT_CANCEL or PVA_PROTO_DESTROY_REQUEST to IOC
     * 
     * No need to wait for reply
     * 
     * If the channel is lost or destroyed, the server has already removed the subscription. In this case
     * the server channel ID is not valid any more, and a CA server closes the connection for an unknown ID.
     */
    private cancel() {
        const channel = this.channel;
        if (channel.getState() !== Channel_STATES.CREATED) {
            return;
        }
        if (channel.getProtocol() === "ca") {
            // type, count and IDs identify the subscription
            this.channel.requireTcpTransport().send(generateCAHeader(
                CA_COMMANDS.CA_PROTO_EVENT_CANCEL, 0, this.dbrType, this.valueCount, channel.getChannelServerID(), this.subscriptionId
            ));
        } else {
            // as the PVXS client does, the server accepts it also when the subscription is not complete yet
            channel.sendPvaRequest(PVA_COMMANDS.PVA_PROTO_DESTROY_REQUEST, this.subscriptionId);
        }
    }

    // ------------------------- destroy ----------------------------

    /**
     * Hard destroy this channel monitor. The ChannelMonitor state becomes ChannelMonitor_STATES.DESTROYED
     * 
     * It happens when we want to completely remove this monitor, or when the EPICS TCA quits.
     */
    destroyHard() {
        this.destroy("hard");
    }

    /**
     * Soft destroy the channel monitor. The ChannelMonitor state becomes ChannelMonitor_STATES.FAILED
     * 
     * It happens when the channel or TCP transport has a problem, we want to keep on using this
     * monitor when the channel or TCP connection is recovered.
     * 
     * Do not attempt to manually re-subscribe. It requires the channel to re-connect. 
     * The auto re-subscribing is done in Channel.connect().
     * 
     * The soft destroy disassociate the ChannelMonitor with TCPTransport, keep the 
     * relationship with Channel. This is the major difference between the soft and 
     * hard destroy.
     */
    destroySoft() {
        this.destroy("soft");
    }

    /**
     * Destroy the channel monitor.
     * 
     * (1) update state
     * 
     * (2) cancel the subscription on the server, not expecting a reply. The server does not have it if the monitor FAILED,
     *     and a CA server closes the connection for an unknown subscription.
     * 
     * (3) for hard destroy, remove the association between the monitor and Channel
     * 
     * (4) remove this monitor from TCPTransport
     * 
     * (5) reject all Promises, and do not subscribe again by itself
     */
    private destroy(option: "soft" | "hard") {
        // (1)
        const previousState = this.state;
        if (previousState === ChannelMonitor_STATES.DESTROYED) {
            return;
        }
        this.setState(option === "hard" ? ChannelMonitor_STATES.DESTROYED : ChannelMonitor_STATES.FAILED);

        // (2)
        if (previousState !== ChannelMonitor_STATES.FAILED) {
            this.cancel();
        }

        // (3)
        if (option === "hard") {
            this.channel.removeMonitor(this);
        }

        // (4)
        this.channel.getTcpTransport()?.removeMonitor(this.subscriptionId);

        // (5)
        this.promises.rejectAll(`Channel monitor ${this.channel.getName()} destroyed ${option}`);
        clearTimeout(this.retryTimer);
    }

    // -------------------- getters ---------------------------------

    getSubscriptionId(): number {
        return this.subscriptionId;
    }

    getChannel(): Channel {
        return this.channel;
    }

    getListener() {
        return this.listener;
    }

    getPromises(): Promises {
        return this.promises;
    }

    /** Whether it is only for changed units, limits, precision and state names. Not every CA server supports this. */
    isForProperties(): boolean {
        return this.mask === ChannelMonitor_MASKS.DBE_PROPERTY;
    }

    getState(): ChannelMonitor_STATES {
        return this.state;
    }

    getStateStr(): string {
        return ChannelMonitor_STATES[this.state];
    }

    setState(newState: ChannelMonitor_STATES) {
        this.state = newState;
    }

    getPvaType() {
        return this.pvaType;
    }

    getPvaData() {
        return this.pvaData;
    }

    /**
     * @param overrunType the type of the fields for which the server has left out updates before this one
     */
    setPvaData(newData: any, overrunType?: any) {
        this.pvaData = newData;
        this.overrunType = overrunType;
    }

    /**
     * The client was too slow for the last update, and the server has joined it with others before it. This is the type of
     * the fields that had changed more than once, undefined if there are none. Not every server tells this: one with PVXS
     * never does.
     */
    getOverrunType() {
        return this.overrunType;
    }
}
