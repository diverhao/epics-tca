import { spawn } from "child_process";
import { once } from "events";
import { constants } from "fs";
import { access } from "fs/promises";
import { delimiter, isAbsolute, join } from "path";
import { Worker } from "worker_threads";

import { GlobalMethods } from "../Global/GlobalMethods";
import { portIsBoundInUdp } from "../UDPTransport/portIsBoundInUdp";

const PROGRAM_NAME = process.platform === "win32" ? "caRepeater.exe" : "caRepeater";

/**
 * Find the CA repeater of an EPICS installation on this computer.
 */
async function findProgram(): Promise<string | undefined> {
    const { PATH = "", EPICS_BASE, EPICS_HOST_ARCH } = process.env;
    const folders = PATH.split(delimiter);
    if (EPICS_BASE && EPICS_HOST_ARCH) {
        folders.push(join(EPICS_BASE, "bin", EPICS_HOST_ARCH));
    }
    // a relative folder would depend on the folder where the program was started
    for (const folder of folders.filter(folder => isAbsolute(folder))) {
        const file = join(folder, PROGRAM_NAME);
        try {
            await access(file, constants.X_OK);
            return file;
        } catch {
            // not in this folder
        }
    }
    return undefined;
}

/**
 * Starts a CA repeater if there is none on this computer, in the same way as libca (udpiiu.cpp, caStartRepeaterIfNotInstalled()).
 * 
 * The first choice is the program of an EPICS installation. It does not end with this program, because other CA clients on this 
 * computer may use it by then. If there is no such program, or it does not work, the repeater is a thread of this program.
 */
export class CARepeaterLauncher {
    private thread: Worker | undefined = undefined;
    private programWasTried: boolean = false;
    private isStarting: boolean = false;
    private hasQuit: boolean = false;

    /**
     * @param {number} port UDP port of the repeater
     * 
     * @param {number} clientCheckTime see CARepeater, only for the thread
     */
    constructor(private readonly port: number, private readonly clientCheckTime: number) { }

    /**
     * Start a CA repeater, unless one is running. It can be invoked again at any time.
     * 
     * If two of them are started at the same time, e.g. by two CA clients, the one that finds the port in use ends by itself.
     */
    async start() {
        if (this.isStarting || this.thread !== undefined) {
            return;
        }
        this.isStarting = true;
        try {
            const caRepeaterIsRunning = await portIsBoundInUdp(this.port);
            if (!caRepeaterIsRunning && !await this.startProgram() && !this.hasQuit) {
                this.startThread();
            }
        } catch (e) {
            // the next periodic check tries it again
            GlobalMethods.errorLog(`Cannot start a CA repeater on port ${this.port}`, e);
        } finally {
            this.isStarting = false;
        }
    }

    /**
     * Start the program of an EPICS installation. It is tried only once: when it ends, or does not use the port, the thread is
     * the better choice.
     * 
     * @returns {Promise<boolean>} false if the program cannot be started
     */
    private async startProgram(): Promise<boolean> {
        if (this.programWasTried) {
            return false;
        }
        this.programWasTried = true;
        const file = await findProgram();
        if (file === undefined || this.hasQuit) {
            return false;
        }
        try {
            const program = spawn(file, [], {
                detached: true,
                stdio: "ignore",
                windowsHide: true,
                env: { ...process.env, EPICS_CA_REPEATER_PORT: `${this.port}` },
            });
            program.unref();
            program.once("exit", () => void this.start());
            await once(program, "spawn");
            GlobalMethods.infoLog(`Started CA repeater ${file}`);
            return true;
        } catch (e) {
            GlobalMethods.errorLog(`Cannot start CA repeater ${file}`, e);
            return false;
        }
    }

    private startThread() {
        const thread = new Worker(__dirname + "/runCARepeater.js", {
            workerData: { port: this.port, clientCheckTime: this.clientCheckTime },
        });
        this.thread = thread;
        thread.on("error", (e: Error) => {
            GlobalMethods.errorLog("Error in CARepeater thread:", e);
        });
        // it also exits, with code 0, when another program already runs a CA repeater
        thread.on("exit", (code: number) => {
            if (code !== 0) {
                GlobalMethods.errorLog("CARepeater thread exits with code", code);
            }
            this.thread = undefined;
        });
    }

    /**
     * End the thread, and start nothing any more. The program of an EPICS installation goes on.
     */
    quit() {
        this.hasQuit = true;
        this.thread?.postMessage("quit");
    }
}
