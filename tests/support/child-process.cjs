// Programs that a test has started and that report their process ID in a file. Signals go only to them: the number 0 of an
// empty file means the process group of the test itself.
const { readFileSync } = require("node:fs");

/** @returns {number[]} the IDs in the file, one on each line. A line without its end is still being written. */
function readProcessIds(file) {
    let text;
    try {
        text = readFileSync(file, "utf8");
    } catch {
        return [];
    }
    return text.split("\n").slice(0, -1).map(line => {
        const pid = Number(line);
        if (!/^\d+$/.test(line) || !Number.isSafeInteger(pid) || pid <= 1) throw new Error(`"${line}" in ${file} is not a process ID`);
        return pid;
    });
}

/** Also true for a process that has ended, but was not waited for. */
function isRunning(pid) {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
}

/** Stop the programs that are still running, at the end of a test. */
function stopAll(file) {
    for (const pid of readProcessIds(file)) if (isRunning(pid)) process.kill(pid);
}

module.exports = { readProcessIds, isRunning, stopAll };
