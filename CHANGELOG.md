# Changelog

## 2.0.0

This version comes from the display manager [TDM](https://github.com/diverhao/tdm), which had its own copy of the library for a while. The copy was reviewed several times, compared with EPICS base and PVXS, and tested against real and simulated servers.

**It needs Node.js 22 or later.** Programs that ask for `^1.1.33` stay with version 1.

### Repaired

- **Connections:** a channel comes back after each kind of interruption, with its monitors, and each PV is subscribed only once. A server that no longer answers is found by echo messages. A server that never answers does not hold up the others.
- **Search:** the packets are full, host names and ports are accepted in the address lists, all networks of the computer are searched, also those that come up later, and the search gets slower with time.
- **CA repeater:** it is started if there is none, first the program of an EPICS installation, else a thread. The registration is repeated until it is confirmed.
- **PV Access data:** sizes above 253 (`0xfe` stands in front of them), arrays of structures and unions, variants without a value, null strings, long bit sets, segmented messages, types that are sent only once, and messages that are cut at any place.
- **Writing:** a number that does not fit is refused before anything is sent. A CA text is cut after 39 bytes, as before. 64-bit integers, NaN and texts that are not ASCII arrive as they are. Quick writes keep their order.
- **Reading:** alarm and warning limits that a record does not define are `NaN`, not 0. A late answer does not replace a newer value of the monitor.
- **Damaged messages** do not fill the memory and do not stop the program.

### New

- `ChannelMonitor.getOverrunType()`: the fields for which a PV Access server has left out updates because the client is too slow. Servers of EPICS 7 tell this, PVXS does not.
- A CA and a PVA channel can have the same name.

### Changed

- **Methods must be called on their object:** `setTimeout(() => monitor.restart(), 1000)`, not `setTimeout(monitor.restart, 1000)`. TypeScript does not report this. Only `destroyHard()` of the context, a channel and a monitor still works without its object.
- `createMonitor()` and `createMonitorPva()` have no parameters for a repeated subscription any more, the library does this itself. The fourth one of `createMonitorPva()` is now a function that gets the monitor before its first value. Remove an old `true` or `false` there.
- The fourth parameter of `putPva()` is now the time limit for reading the type of the PV. There is no read-back. Remove an old `true` or `false` there, it would be taken for a time.
- `put(value, time, true)` returns `undefined` when it fails. Version 1 returned 0 after the time limit, and threw an error for a value that does not fit.
- `createMonitor()` returns a monitor in the state `SUBSCRIBING` if the server does not answer in time. In version 1 the state was `FAILED`.
- `getChannel()` finds a channel by its name only, `getChannelByClientID()` by its number.
- `getResolvedChannelsByName()` has the protocol in the key: `ca://NAME`, `pva://NAME`. The lists of channels that are not connected still have the name alone.
- `Context_STATES.FAILED` and `ChannelMonitor_STATES.PAUSED` are gone, and some states have another number. Use the names, not the numbers.

| Version 1 | Version 2 |
| --- | --- |
| `channel.setDestroySoftCallback(f)`, `setDestroyHardCallback(f)` | `channel.destroySoftCallback = f`, `channel.destroyHardCallback = f` |
| `channel.getValue()`, `getDbrValue()`, `getDbrMeta()` | `channel.getDbrData()` |
| `channel.monitors` | `channel.getMonitors()` |
| `context.getEnv()` for all settings | `context.getEnvInstance().getEnv()` |
| `context.setLogLevel(level)` | the second argument of `new Context(settings, level)`, or `GlobalMethods.logLevel = level` |
| `context.getEnvSource()` | `context.getEnvInstance().getEnvSource()` |
| `channel.getServerAddress()`, `getServerTcpPort()` | `channel.getTcpTransport()?.getServerAddress()`, `getServerPort()` |
| `channel.getAccessRightStr()` | `Channel_ACCESS_RIGHTS[channel.getAccessRight()]` |
| `channel.getDbrTypeStr()` | `Channel_DBR_TYPES[channel.getDbrType()]` |
| `monitor.pvaData`, `monitor.pvaType` | `monitor.getPvaData()`, `monitor.getPvaType()` |
| `monitor.pause()`, `resume()` | `monitor.destroyHard()`, and a new monitor |

### Removed

- PV Access RPC, process, put-get and array requests: `submitPvaRpc()`, `processPva()`, `putAndGetPva()`, `getPvaArray()`. Use version 1 if you need them.
- `TaskScheduler`, `DbrStruct`, `ChannelPromises`, `ContextPromises`, `TCPTransportPromises`, and more functions that were meant for the inside of the library. They have no replacement. The compiler finds each place in a TypeScript project.
- The packages `buffer` and `utf-8-validate` are not needed any more.
- The npm package has only the compiled library. The generated documentation and the notes for developers are not in it.
