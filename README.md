# epics-tca

An [EPICS](https://epics-controls.org/) client for Channel Access (CA) and PV Access (PVA), written in TypeScript. It speaks both protocols itself, so EPICS does not have to be installed. It runs in [Node.js](https://nodejs.org/) 22 or later and in the main process of Electron.

- [Install](#install)
- [Channel Access](#channel-access)
- [PV Access](#pv-access)
- [Settings](#settings)
- [Good to know](#good-to-know)
- [Changes from version 1](#changes-from-version-1)
- [Development](#development)

## Install

Version 2 is not on npm: `npm install epics-tca` gives you version 1. Make the package file from this repository instead:

```sh
git clone https://github.com/diverhao/epics-tca.git
cd epics-tca
npm ci
npm test
npm pack
```

The result is `epics-tca-2.0.0.tgz`. Copy it into your project and install it there:

```sh
npm install ./epics-tca-2.0.0.tgz
```

TypeScript projects also need `@types/node`.

## Channel Access

### Read a value

```js
const { Context } = require("epics-tca");

async function main() {
    const context = new Context();
    await context.initialize();
    const channel = await context.createChannel("SYS:TEMP", "ca", 3);
    const data = await channel?.get();
    console.log("SYS:TEMP is", data?.value);
    context.destroyHard();
}
main();
```

`get()` reads the value alone. For more, give the type that you want, for example the value with alarm and time stamp:

```js
const { Channel_DBR_TYPES } = require("epics-tca");
const data = await channel.get(1, Channel_DBR_TYPES.DBR_TIME_DOUBLE);
// { value: 21.5, status: 0, severity: 0, secondsSinceEpoch: ..., nanoSeconds: ... }
```

`secondsSinceEpoch` counts from 1 January 1990, as in EPICS: `new Date((data.secondsSinceEpoch + 631152000) * 1000)`. The time stamps of PV Access count from 1970.

### Write a value

```js
await channel.put(9527);
```

With `await channel.put(9527, 5, true)` the call waits up to 5 seconds until the server has processed the record. The result is then the status code of the server, 1 for success, or `undefined` if there was no answer or the value does not fit. A text is cut after 39 bytes.

### Follow a value

```js
const monitor = await channel.createMonitor(undefined, monitor => {
    const { value, severity } = monitor.getChannel().getDbrData();
    console.log("new value", value, "severity", severity);
});
// later
monitor.destroyHard();
```

## PV Access

```js
const { Context } = require("epics-tca");

async function main() {
    const context = new Context();
    await context.initialize();
    const channel = await context.createChannel("SYS:TEMP", "pva", 3);

    // the complete structure, or only one field of it (the IOCs of EPICS base still send all of it)
    const all = await channel?.getPva(1);
    console.log("SYS:TEMP is", all?.value, "severity", all?.alarm?.severity);
    const part = await channel?.getPva(1, "alarm");
    console.log("the alarm alone", part);

    // write to the field "value"
    await channel?.putPva("value", [9527], 1);

    // follow all changes. An update only has the fields that have changed.
    const monitor = await channel?.createMonitorPva(1, "", monitor => {
        console.log("update", monitor.getPvaData());
    });
    setTimeout(() => {
        monitor?.destroyHard();
        context.destroyHard();
    }, 1000);
}
main();
```

If the server leaves out updates because the client is too slow, `monitor.getOverrunType()` has the fields concerned. Servers of EPICS 7 tell this, servers made with PVXS do not.

64-bit integers are `bigint`.

## Settings

The usual EPICS environment variables are read, such as `EPICS_CA_ADDR_LIST`, `EPICS_CA_AUTO_ADDR_LIST`, `EPICS_CA_SERVER_PORT`, `EPICS_PVA_ADDR_LIST` and `EPICS_PVA_BROADCAST_PORT`. The ones given to the context come first:

```js
const context = new Context({ EPICS_CA_ADDR_LIST: "10.0.0.5 10.0.0.6", EPICS_CA_AUTO_ADDR_LIST: "NO" });
```

`context.getEnvInstance().getEnv()` returns the values in use. Name servers (`EPICS_CA_NAME_SERVERS`, `EPICS_PVA_NAME_SERVERS`) are not supported yet.

## Good to know

- **All times are in seconds.**
- **A channel that is not found is searched on and on.** Without the third argument, `createChannel()` waits until it is found. With it, the result is `undefined` after that time.
- **Lost connections come back by themselves,** and the monitors with them.
- **Nothing is thrown when a server fails.** `get()`, `getPva()` and `createMonitorPva()` then return `undefined`, and `putPva()` returns a status. `createMonitor()` returns its monitor all the same, and this goes on waiting for the server. `monitor.getState()` is `ChannelMonitor_STATES.SUBSCRIBED` once there is a value.
- **`context.destroyHard()` ends everything.** Without it the program goes on running.
- **CA repeater:** if there is none on the computer, the library starts one. The program `caRepeater` of an EPICS installation goes on after your program has ended, as with other CA clients.

## Changes from version 1

Version 2 comes from the display manager [TDM](https://github.com/diverhao/tdm), where the library was reviewed and tested for a long time. It has many repairs, and about 40 % less code. See [CHANGELOG.md](CHANGELOG.md) for the list, and for the functions that are gone.

## Development

```sh
npm ci
npm test
```

`npm test` compiles the library and runs all tests. They use small servers on the same computer, no IOC is needed. `npm run compile` writes to `lib/`.

## License

ISC
