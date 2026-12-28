import { Buffer } from "buffer";
import type { type_split_messages } from "../Global/GlobalMethods";

/**
 * Collect the data of a TCP connection until there is a complete message.
 * 
 * TCP delivers a stream in chunks that may start and end anywhere in a message. A large array arrives in many chunks. 
 * They are joined only once, when the message is complete, instead of copying all earlier data for each new chunk.
 */
export class ReceiveBuffer {
    private chunks: Buffer[] = [];
    private size: number = 0;
    private requiredSize: number = 0;

    constructor(private readonly split: (data: Buffer) => type_split_messages) {
    }

    /**
     * Add a chunk.
     * 
     * @returns the complete messages, and if the data that follows them is corrupt
     */
    add(chunk: Buffer): { messages: Buffer[], isCorrupt: boolean } {
        this.chunks.push(chunk);
        this.size = this.size + chunk.length;
        if (this.size < this.requiredSize) {
            return { messages: [], isCorrupt: false };
        }

        const data = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks, this.size);
        const { messages, residualMessage, requiredSize, isCorrupt } = this.split(data);
        this.chunks = residualMessage.length > 0 ? [residualMessage] : [];
        this.size = residualMessage.length;
        this.requiredSize = requiredSize;
        return { messages, isCorrupt };
    }

    clear() {
        this.chunks = [];
        this.size = 0;
        this.requiredSize = 0;
    }
}
