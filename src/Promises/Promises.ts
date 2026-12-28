type type_promise = {
    promise: Promise<any>;
    resolve: (result: any) => void;
    reject: (reason: any) => void;
    timer: NodeJS.Timeout | undefined;
};

/**
 * Named Promises, for functions that wait for a message from a server.
 * 
 * The waiting function calls `await promises.append("name")`, and the function that handles the message calls 
 * `promises.resolve("name", result)` or `promises.reject("name", reason)`.
 * 
 * Take the Promise before any other await. A Promise that is settled is removed at once, so `get("name")` does not find 
 * it any more.
 */
export class Promises {
    private readonly queue: Map<string, type_promise> = new Map();

    /**
     * Add a Promise and get it.
     * 
     * @param {boolean} rejectAndReplaceExisting When there is a Promise with this name, reject and replace it if true, or wait
     *                                           for the same one if false. A Promise is never dropped silently, because the
     *                                           function that waits for it would never end.
     * 
     * @param {number | undefined} timeout Reject the Promise after this time in second. undefined means never
     */
    append(name: string, rejectAndReplaceExisting: boolean = true, timeout: number | undefined = undefined): Promise<any> {
        const existing = this.queue.get(name);
        if (existing !== undefined) {
            if (!rejectAndReplaceExisting) {
                return existing.promise;
            }
            this.reject(name, "replaced by a new one");
        }

        const { promise, resolve, reject } = Promise.withResolvers<any>();
        // a rejection that nobody waits for must not stop the program
        promise.catch(() => { });
        const timer = timeout === undefined ? undefined : setTimeout(() => this.reject(name, "timeout"), timeout * 1000);
        this.queue.set(name, { promise, resolve, reject, timer });
        return promise;
    }

    get(name: string): Promise<any> | undefined {
        return this.queue.get(name)?.promise;
    }

    getAllPromiseNames(): string[] {
        return [...this.queue.keys()];
    }

    resolve(name: string, result: any) {
        this.remove(name)?.resolve(result);
    }

    reject(name: string, reason: any) {
        this.remove(name)?.reject(reason);
    }

    rejectAll(reason: any) {
        for (const name of this.getAllPromiseNames()) {
            this.reject(name, reason);
        }
    }

    private remove(name: string): type_promise | undefined {
        const entry = this.queue.get(name);
        this.queue.delete(name);
        clearTimeout(entry?.timer);
        return entry;
    }
}
