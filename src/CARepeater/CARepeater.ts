import { Buffer } from "buffer";
import { createSocket, type RemoteInfo, type Socket } from "dgram";
import { networkInterfaces } from "os";
import { parentPort } from "worker_threads";

import { CA_COMMANDS, CA_MSG_HEADER_OFFSETS, CA_MSG_HEADER_SIZE } from "../Global/Constants";
import { GlobalMethods, ipString2Int, printMsg, type_log_levels } from "../Global/GlobalMethods";
import { portIsBoundInUdp } from "../UDPTransport/portIsBoundInUdp";
import { CARepeaterClient } from "./CARepeaterClient";

/**
 * It receives the beacons of all CA servers on the network, and forwards them to the CA clients on this computer.
 * 
 * This thread belongs to the program that uses the library, and ends with it.
 */
export class CARepeater {
    private socket: Socket | undefined = undefined;
    // key is the address and port of the client
    private readonly clients: Map<string, CARepeaterClient> = new Map();
    private checkClientsInterval: NodeJS.Timeout | undefined = undefined;
    // quit() may be called while run() still checks the port
    private hasQuit: boolean = false;

    /**
     * @param {number} port UDP port of the repeater, default is 5065
     * 
     * @param {number} clientCheckTime Period in second to look for clients that do not exist any more
     */
    constructor(private readonly port: number, private readonly clientCheckTime: number) {
        GlobalMethods.logLevel = type_log_levels.error;
    }

    /**
     * Create and bind socket, listen to the messages
     */
    async run() {
        const caRepeaterIsRunning = await portIsBoundInUdp(this.port);
        if (this.hasQuit) {
            return;
        }
        if (caRepeaterIsRunning) {
            GlobalMethods.infoLog(`There is already a CA Repeater running. Quit.`);
            this.quit();
            return;
        }

        const socket = createSocket({ type: "udp4", reuseAddr: true });
        this.socket = socket;
        socket.on("error", (e: Error) => {
            GlobalMethods.errorLog(`Error occurs on CARepeater port ${this.port}, quit.`, e);
            this.quit();
        });
        socket.on("message", (msg: Buffer, info: RemoteInfo) => this.messageHandler(msg, info));
        // to the wildcard address
        socket.bind({ port: this.port });

        this.checkClientsInterval = setInterval(() => this.checkClients(), this.clientCheckTime * 1000);
    }

    private messageHandler(msg: Buffer, info: RemoteInfo) {
        printMsg(msg, info, "Received UDP");
        if (msg.length === 0) {
            // libca registers with an empty message
            this.handle_CA_REPEATER_REGISTER(info);
        } else if (msg.length >= CA_MSG_HEADER_SIZE) {
            const command = msg.readUInt16BE(CA_MSG_HEADER_OFFSETS.command);
            if (command === CA_COMMANDS.CA_REPEATER_REGISTER) {
                this.handle_CA_REPEATER_REGISTER(info);
            } else if (command === CA_COMMANDS.CA_PROTO_RSRV_IS_UP) {
                this.handle_CA_PROTO_RSRV_IS_UP(msg, info);
            }
        }
    }

    /**
     * Remove the clients whose program has ended.
     */
    private checkClients() {
        for (const [key, client] of this.clients) {
            void client.isAlive().then(isAlive => {
                if (!isAlive) {
                    GlobalMethods.infoLog(`CARepeater client ${key} removed.`);
                    this.removeClient(key);
                }
            });
        }
    }

    /**
     * Register a new client, or confirm the registration of an existing one.
     */
    private handle_CA_REPEATER_REGISTER({ address, port }: RemoteInfo) {
        // make sure the registration request is from local computer
        if (!Object.values(networkInterfaces()).some(addresses => addresses?.some(local => local.address === address))) {
            return;
        }
        const key = `${address}:${port}`;
        const existingClient = this.clients.get(key);
        if (existingClient !== undefined) {
            existingClient.confirm();
        } else {
            // it sends the confirmation when it is connected
            this.clients.set(key, new CARepeaterClient(address, port, () => this.removeClient(key)));
        }
    }

    /**
     * Forward a beacon to all clients.
     */
    private handle_CA_PROTO_RSRV_IS_UP(msg: Buffer, info: RemoteInfo) {
        // An IOC does not send its address. A program that relays beacons between networks may have filled it in already.
        const addressInt = ipString2Int(info.address);
        if (msg.readUInt32BE(CA_MSG_HEADER_OFFSETS.parameter2) === 0 && addressInt !== undefined) {
            msg.writeUInt32BE(addressInt, CA_MSG_HEADER_OFFSETS.parameter2);
        }
        for (const client of this.clients.values()) {
            client.send(msg);
        }
    }

    private removeClient(key: string) {
        this.clients.get(key)?.quit();
        this.clients.delete(key);
    }

    quit() {
        if (this.hasQuit) {
            return;
        }
        this.hasQuit = true;
        this.socket?.close();
        clearInterval(this.checkClientsInterval);
        for (const key of this.clients.keys()) {
            this.removeClient(key);
        }
        // quit the process, better not use process.exit()
        parentPort?.close();
    }
}
