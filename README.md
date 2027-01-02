# local-netatmo

Read a HomeKit-compatible Netatmo Weather Station over your LAN and expose its measurements through a Hono HTTP service on Node.js. No Netatmo cloud API credentials or Apple account credentials are used by this adapter. The station still needs its normal initial setup.

**Status: local pairing and live Hono API readings verified with a Netatmo Weather Station and four accessories.** Saved credentials also work after a service restart. Server deployment and comparison against the Netatmo app remain to be validated. See [validation](docs/validation.md).

## What is available

| Measurement | HomeKit support |
| --- | --- |
| Temperature, humidity | Indoor, outdoor and compatible additional modules |
| CO₂ concentration, CO₂ detected, air quality | Indoor and compatible additional indoor modules |
| Battery, low battery | Verified on outdoor module, rain gauge and anemometer |
| Pressure, noise, rain, wind | Not exposed by Netatmo HomeKit |

Only characteristics reported by the station are returned; absent modules or metrics are not synthesized. Netatmo documents [supported measurements](https://helpcenter.netatmo.com/hc/en-us/articles/360010067180-What-can-you-do-with-a-Station-paired-with-Apple-HomeKit) and [HomeKit activation](https://helpcenter.netatmo.com/hc/en-us/articles/360010066080-How-do-I-activate-Apple-HomeKit-on-my-Weather-Station). Check compatibility in the Weather app; older station hardware may not support HomeKit.

## First run

Use Node.js 24 or newer, npm, and a machine on the station's LAN. Discovery uses UDP 5353: with a configured IPv4 address it queries the station directly first, then falls back to multicast DNS. Reserve the station's IP in DHCP.

```sh
npm ci
cp .env.example .env
```

Edit `.env` and set `NETATMO_HOST` to your station's IP. The HomeKit port is discovered; it is not necessarily 80 or 443.

```sh
npm run discover
```

Discovery first tries a direct query to `NETATMO_HOST` for up to three seconds. If that returns nothing, it browses multicast DNS for approximately eight seconds. It prints matching devices with their HomeKit identifier, TCP port and `availableToPair` flag. `[]` means no matching advertisement was received. Temporarily remove `NETATMO_HOST` to list all HomeKit devices. Discovery is read-only and does not pair or reset anything.

### Prepare the station for the adapter

For a station currently paired with Apple Home:

1. **Remove the station from its current home in the Apple Home app.**
2. **Reset the device following the [official Netatmo HomeKit reset procedure](https://helpcenter.netatmo.com/hc/en-us/articles/360010066720-How-do-I-reset-the-Station-Apple-HomeKit-procedure).** Reconnect its Wi-Fi afterward using the Netatmo Weather app's [network configuration instructions](https://helpcenter.netatmo.com/hc/en-us/articles/360021158611-I-have-changed-Wi-Fi-access-point-or-I-have-moved-How-do-I-reconfigure-my-connection).
3. **Use the HomeKit setup code printed on the back of the device.** Enter the eight-digit code as `XXX-XX-XXX` when running `npm run pair` below. Do not scan it into Apple Home or complete Apple Home pairing again; the station must remain available for this adapter.

The reset clears Wi-Fi settings and HomeKit pairing. Netatmo states that historical readings linked to your account are preserved. Older stations without a printed code require Netatmo's [code recovery/activation procedure](https://helpcenter.netatmo.com/hc/en-us/articles/360010155199-I-ve-lost-the-Apple-HomeKit-pairing-code-what-do-I-do).

Keep the code private. The CLI prompts without echoing it and never saves it. Do not pass it as a command argument or commit it.

An already paired accessory normally does not accept another initial `pair-setup` just because you know its setup code. This adapter does not import Apple Home credentials or bridge the station back into Apple Home. Removing it affects its availability in Apple Home and related automations.

### Pair and read

Once the station advertises `availableToPair: true`:

```sh
npm run pair
# Enter the code locally as XXX-XX-XXX.
npm start
```

Before discovery or the setup code prompt, `npm run pair` checks for an existing `PAIRING_FILE` and tests creating, writing, renaming and removing a private temporary file in its directory. If this fails, no pairing is attempted. Check permissions and container volume ownership using the account that runs the command.

Pairing creates `data/pairing.json` with mode `0600`, then attempts a real sensor read. The containing directory is created with mode `0700`. Treat this file as a device credential. Back it up privately and keep it when moving the adapter to another host. The CLI refuses to overwrite an existing pairing. If storage fails after the station accepts pairing, check the file and run `npm run discover` before retrying. If the verification read fails after pairing, keep the saved credentials and investigate connectivity instead of pairing again.

```sh
curl http://127.0.0.1:3000/api/readings
curl http://127.0.0.1:3000/ready
```

The default service listens on loopback. See [API and configuration](docs/api.md) and [deployment](docs/deployment.md) for server integration.

### Use HomeKit notifications in the API (opt-in)

Set `UPDATE_MODE=events` in the API environment and restart the server with its existing pairing. Check `GET /api/status` for `events.state`, `subscribed` and `verifiedAt`. Stop any separate diagnostic watcher first. One background worker shares the latest complete state across REST clients. No new pairing or data migration is needed.

A full read every 15 minutes updates non-reporting measurements and checks station reachability. Set `RESYNC_INTERVAL_SECONDS` to change this. A failed session discards the event state and REST falls back to ordinary on-demand reads. Return to `UPDATE_MODE=poll` and restart to disable background activity. Older clients with a two-minute freshness check should stay in polling mode until upgraded. See [API details](docs/api.md).

### Stream live readings

Once event mode is connected, try the following in another terminal on the server (loopback without a token).

```sh
curl -N http://127.0.0.1:3000/api/events
```

For a protected server, include the same Bearer header as for REST. Every `snapshot` contains all modules. Reconnect after a disconnect to receive the latest state. Existing REST clients can continue using `/api/readings`. See [stream format and fallback](docs/api.md#live-readings-over-sse).

### Watch HomeKit events (experimental)

From the project directory, use the same environment and saved pairing as the API. No setup code is needed.

```sh
npm run watch
```

This standalone diagnostic reads the station once, then requests notifications for supported measurements that advertise the HomeKit `ev` permission. It leaves the API, cache and pairing file unchanged. In the supplied container image, run `node src/watch-cli.js` with the same environment and pairing volume.

Example output with simulated data (UTC timestamps omitted):

```text
[1.11] temperature subscribed, initial 24 °C
[1.21] humidity rejected (-70406), initial 55 %
[1.31] battery read only, initial 89 %
event [1.11] temperature 24 -> 26 °C
```

Match `[accessoryID.characteristicID]` to `characteristic` in `GET /api/readings`. A successful subscription still needs a real event to confirm delivery. `read only` means no events were advertised, `rejected` includes the station's error code and `unconfirmed` means a per-characteristic result was missing. The command exits if there are no active subscriptions.

For a hardware check, compare the initial readings with the API, then watch for 24–48 hours. Note which measurements deliver events and how often. Timestamps record receipt time. Silence alone cannot distinguish unchanged readings from a silent connection failure. This diagnostic does no periodic polling.

After a detected disconnect, the watcher waits five seconds, reads the full state again and resubscribes. Failed reconnections use increasing delays up to 60 seconds. Initial connection failure or a 30-second setup timeout stops the command. Press Ctrl+C to stop. Keep logs private and share only sanitized observations.

## Development

```sh
npm ci
npm run check
npm audit --omit=optional --audit-level=high
```

The project uses the TCP/IP modules of [hap-controller](https://github.com/Apollon77/hap-controller-node) directly. `.npmrc` disables dependency lifecycle scripts and omits optional Bluetooth native dependencies, which this project does not need. Keep that configuration when installing; the full optional dependency tree can report unrelated Bluetooth dependency advisories.

Tests cover data mapping, caching, error responses, authentication, configuration, credential storage, event subscriptions and worker termination. Each API station read uses a disposable worker process with a 15-second deadline. Pairing allows 90 seconds and is never automatically retried. The HTTP API is read-only; it has no pairing, reset, or characteristic-write routes.

## Publishing

This project is shared publicly for reuse. Live HomeKit access has been verified; remaining deployment and recovery checks are recorded in the validation guide. Do not publish `.env`, `data/`, station identifiers, setup codes or captured real accessory databases. Follow [the release checklist](docs/validation.md) before calling a release verified. CI runs tests and the IP-only dependency audit. `private: true` prevents accidental npm publishing and does not prevent publishing source on GitHub.
