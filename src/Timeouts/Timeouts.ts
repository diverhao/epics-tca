/**
 * Named one-shot timers that can be cleared together.
 */
export class Timeouts {
    private readonly timers: Map<string, NodeJS.Timeout> = new Map();

    /**
     * Run a function once after some seconds. It replaces a running timer with the same name.
     */
    start(name: string, seconds: number, callback: () => void) {
        this.clear(name);
        this.timers.set(name, setTimeout(() => {
            this.timers.delete(name);
            callback();
        }, seconds * 1000));
    }

    isRunning(name: string): boolean {
        return this.timers.has(name);
    }

    clear(name: string) {
        clearTimeout(this.timers.get(name));
        this.timers.delete(name);
    }

    clearAll() {
        for (const name of this.timers.keys()) {
            this.clear(name);
        }
    }
}
