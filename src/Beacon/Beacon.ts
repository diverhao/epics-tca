/**
 * What a beacon tells about its server
 */
export type type_beacon_result = {
    // the server may have been started, stopped or restarted: channels that are searched may exist now
    isAnomaly: boolean;
    // an existing connection to this server may be lost
    networkChanged: boolean;
};

const NOTHING_NEW: type_beacon_result = { isAnomaly: false, networkChanged: false };

/**
 * The beacons of one Channel Access server
 * 
 * A CA server sends its beacons with a constant period, and faster after it was started. An irregular beacon means that the 
 * server or the network has changed. This is the algorithm of libca (bhe.cpp).
 */
export class Beacon {
    // both undefined before the first beacon, unit is milli-second
    private lastBeaconTime: number | undefined = undefined;
    private averagePeriod: number | undefined = undefined;
    private lastBeaconId: number = -1;
    private periodIsStable: boolean = false;
    private isSecondBeacon: boolean = true;

    /**
     * @param {number} serverCaMinorVersion Since 4.10 the beacons are numbered
     * 
     * @param {number} listeningSince When we started to listen to the beacons of all servers
     */
    constructor(readonly serverCaMinorVersion: number, private readonly listeningSince: number) {
    }

    /**
     * Handle a beacon that arrives now.
     */
    update(beaconId: number): type_beacon_result {
        const now = Date.now();
        const lastBeaconTime = this.lastBeaconTime;
        const lastBeaconId = this.lastBeaconId;
        this.lastBeaconId = beaconId;

        if (lastBeaconTime === undefined) {
            // We cannot tell yet if the server is new, or if it was running long before us. The 2nd beacon decides.
            this.lastBeaconTime = now;
            return NOTHING_NEW;
        }

        if (this.serverCaMinorVersion >= 10) {
            const advance = beaconId >= lastBeaconId ? beaconId - lastBeaconId : 0xffffffff - lastBeaconId + beaconId;
            if (advance === 0 || advance > 0xffffffff - 256) {
                // the same beacon on another route
                return NOTHING_NEW;
            }
            if (advance > 1 && advance < 4) {
                // one or two beacons are lost
                this.lastBeaconTime = now;
                return NOTHING_NEW;
            }
        }

        this.lastBeaconTime = now;
        return this.comparePeriod(now - lastBeaconTime, lastBeaconTime);
    }

    /**
     * |period / average period|period is stable|result                                |
     * |-----------------------|----------------|--------------------------------------|
     * |>= 3.25                |                |anomaly and network change            |
     * |1.25 to 3.25           |yes             |anomaly                               |
     * |1.25 to 3.25           |no              |normal, this is the new average period|
     * |0.8 to 1.25            |                |normal, the period is stable          |
     * |<= 0.8                 |yes             |anomaly and network change            |
     * |<= 0.8                 |no              |normal, the period is stable          |
     */
    private comparePeriod(period: number, previousBeaconTime: number): type_beacon_result {
        const average = this.averagePeriod;
        const isSecondBeacon = this.isSecondBeacon;
        this.isSecondBeacon = false;

        // 2nd beacon, or 1st beacon after the network has changed
        if (average === undefined) {
            this.averagePeriod = period;
            // If we had listened for longer than a beacon period before the 1st beacon arrived, the server was not
            // running at that time. So it is a new server, which may have the channels that we search for.
            return { isAnomaly: isSecondBeacon && period <= previousBeaconTime - this.listeningSince, networkChanged: false };
        }

        const isLate = period >= average * 1.25;
        const isEarly = period <= average * 0.8;
        if (period >= average * 3.25 || (isEarly && this.periodIsStable)) {
            this.periodIsStable = false;
            this.averagePeriod = undefined;
            return { isAnomaly: true, networkChanged: true };
        }

        this.averagePeriod = isLate && !this.periodIsStable ? period : period * 0.125 + average * 0.875;
        if (!isLate) {
            this.periodIsStable = true;
        }
        return { isAnomaly: isLate && this.periodIsStable, networkChanged: false };
    }
}
