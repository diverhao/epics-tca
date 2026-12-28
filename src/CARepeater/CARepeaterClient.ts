import { Buffer } from "buffer";
import { createSocket, type Socket } from "dgram";

import { CA_COMMANDS } from "../Global/Constants";
import { generateCAHeader, GlobalMethods, ipString2Int, printMsg } from "../Global/GlobalMethods";
import { portIsBoundInUdp } from "../UDPTransport/portIsBoundInUdp";

/**
 * Represent a client of CA repeater
 * 
 * It has a socket that is connected to the UDP port of this client, so that the system reports when the port does not exist any more.
 */
export class CARepeaterClient {
    private readonly socket: Socket = createSocket({ type: "udp4", reuseAddr: false });
    private isConnected: boolean = false;
    private hasQuit: boolean = false;

    /**
     * @param {() => void} onError The client cannot be reached
     */
    constructor(private readonly address: string, private readonly port: number, onError: () => void) {
        this.socket.on("error", (e: Error) => {
            if (this.hasQuit) {
                return;
            }
            GlobalMethods.infoLog(`CARepeater client ${address}:${port} error, closing socket.`, e);
            onError();
        });
        this.socket.on("connect", () => {
            this.isConnected = true;
            this.confirm();
        });
        // if fails, the above 'error' event is emitted
        this.socket.connect(port, address);
    }

    /**
     * Tell the client that it is registered.
     */
    confirm() {
        this.send(generateCAHeader(CA_COMMANDS.CA_REPEATER_CONFIRM, 0, 0, 0, 0, ipString2Int(this.address) ?? 0));
    }

    send(msg: Buffer) {
        // a beacon may arrive before the socket is connected, there will be another one soon
        if (this.isConnected) {
            printMsg(msg, { address: this.address, port: this.port }, "Sending UDP");
            this.socket.send(msg);
        }
    }

    /**
     * Check if the program that uses this UDP port still exists. It is kept when the port cannot be checked.
     */
    isAlive(): Promise<boolean> {
        return portIsBoundInUdp(this.port).catch(() => true);
    }

    quit() {
        this.hasQuit = true;
        this.isConnected = false;
        this.socket.close();
    }
}
