/**
 * The CA repeater in a worker thread. CARepeaterLauncher starts it when there is no other CA repeater on this computer.
 */

import { CARepeater } from "./CARepeater";
import { workerData, parentPort } from "worker_threads";

const repeater = new CARepeater(workerData["port"], workerData["clientCheckTime"]);
void repeater.run();

parentPort?.on("message", (message: string) => {
    if (message === "quit") {
        repeater.quit();
    }
});
