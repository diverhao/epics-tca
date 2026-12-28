/**
 * Named periodic timers that can be cleared together.
 */
export class Intervals {
    private readonly timers: Map<string, NodeJS.Timeout> = new Map();

    /**
     * Run a function periodically. It replaces a running timer with the same name.
     * 
     * @param {number} period unit is second
     * 
     * @param {boolean} immediately run the function also right now, not only after the first period
     */
    start(name: string, period: number, callback: () => void, immediately: boolean = true) {
        this.clear(name);
        this.timers.set(name, setInterval(callback, period * 1000));
        if (immediately) {
            callback();
        }
    }

    getNames(): string[] {
        return [...this.timers.keys()];
    }

    clear(name: string) {
        clearInterval(this.timers.get(name));
        this.timers.delete(name);
    }

    clearAll() {
        for (const name of this.timers.keys()) {
            this.clear(name);
        }
    }
}
