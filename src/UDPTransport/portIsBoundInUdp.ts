import { createSocket } from "dgram";

/**
 * Check if a UDP port is used by any program on this computer.
 * 
 * It is done by trying to bind this port using reuseAddr = false option.
 *
 * @throws when the port cannot be checked, for example because the computer has no socket left
 */
export const portIsBoundInUdp = async (port: number): Promise<boolean> => {
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    const socket = createSocket({ type: "udp4", reuseAddr: false });
    socket.on("error", (e: NodeJS.ErrnoException) => e.code === "EADDRINUSE" ? resolve(true) : reject(e));
    socket.on("listening", () => resolve(false));
    // to the wildcard address
    socket.bind({ port: port });
    try {
        return await promise;
    } finally {
        // a socket that cannot be bound must be closed, too
        socket.close();
    }
}
