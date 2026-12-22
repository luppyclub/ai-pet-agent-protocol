# AIPAP feeder firmware (ESPHome)

> **Warning: prototype, not tested on real hardware.** The logic is covered by tests on
> Linux and the ESP32 example compiles in CI, but no feeder has been built and run with it,
> and its MQTT connection has not been run against a real broker.
> Never make it the only source of food for a pet. Keep another source, check the bowl, and
> watch the first days of any build. Motors jam, hoppers run empty, clocks and power fail.

An [ESPHome](https://esphome.io/) external component for the `feeder` capability of the
[AIPAP device profile 0.2](../docs/DEVICES.md). ESPHome provides Wi-Fi, MQTT, updates, and
sensor drivers; the component adds the profile: description and state, events, commands
with an id and expiry, limits stored and enforced on the device, an offline schedule, and
an event queue that survives an outage.

| Path | Content |
| --- | --- |
| `esphome/components/aipap/core.cpp` | The device rules, with no ESPHome dependency |
| `esphome/components/aipap/aipap.cpp` | Flash storage, clock, MQTT, motor, sensors |
| `esphome/feeder-esp32.yaml` | A self-made ESP32 feeder |
| `esphome/feeder-host.yaml` | The same logic on Linux without hardware |
| `tests/` | Tests of the rules and a run of the host example |

## Status

| Part | Status |
| --- | --- |
| Feeder with a motor and a pulse sensor | Prototype; not tested on hardware |
| MQTT over TLS | Compiles for ESP32; not tested against a broker |
| Weighed portions (`sensing: weight`), `sensing: none` | `planned` |
| Failure reasons `motor`, `empty`, `sensor` | `planned`; every missing pulse is reported as `jam` |
| Fountain, litter box, scale, tracker | `planned` |
| Gateway that pairs devices and publishes commands | [Reference gateway](../cloud/README.md) in `cloud/`; this firmware has not been run against it |

## Try it without hardware

Needs [ESPHome](https://esphome.io/install/) 2026.12.2 on Linux.

```sh
esphome run firmware/esphome/feeder-host.yaml
```

A script sets limits, feeds 20 g, repeats the same command (the stored reply comes back and
nothing is dispensed), and asks for more than the portion limit. Every message the device
would publish is printed. ESPHome has no MQTT client on `host`, so this build talks to no
broker. It keeps its state in `~/.esphome/prefs`; delete that folder to start clean.

## Build the ESP32 feeder

Parts: an ESP32 development board, a DS3231 clock module with a backup cell, a geared motor
with its driver or MOSFET module and power supply, a switch or optical sensor that gives one
pulse per portion step, a button, and a mechanism that moves a repeatable amount per step.
Pins are substitutions at the top of the YAML file.

> Some DS3231 modules have a charging circuit for a rechargeable cell. Check yours before
> you fit a non-rechargeable one.

1. Copy `esphome/secrets.example.yaml` to `esphome/secrets.yaml` and fill it in. You need an
   MQTT broker with TLS, a CA certificate, and a separate user for this device that may use
   only the topics in [DEVICES §3.2](../docs/DEVICES.md#32-topics). The
   [reference gateway](../cloud/README.md) issues all of this when it pairs a device.
2. `esphome run firmware/esphome/feeder-esp32.yaml`, over USB the first time.
3. Set the calibration: run one portion with the button, weigh it, and set "Grams per pulse"
   on the device web page (`http://aipap-feeder.local/`).
4. The feeder dispenses nothing until the owner sends `feeder.set_limits`, through the
   gateway API or published by you, see the [examples](../examples/planned/devices/).

The configuration check refuses settings that break the profile: no CA certificate, skipped
certificate verification, a `client_id` other than the `device_id`, a persistent session,
extra MQTT topics, or a reboot when the network is away.

If the program stops answering while the motor runs, as during a firmware update over Wi-Fi,
a separate ESP32 timer stops the motor after about 1 s and the dispense is reported as
`interrupted`. The motor can have turned for up to that second without being counted. This
cut-off is not tested on hardware. It is why `motor_output` must be a `gpio` output on a pin
of the ESP32 itself.

Button: a short press gives one portion within the limits, holding 3 s clears a jam after
you have removed its cause, holding 15 s erases stored data.

## Clock

The device does not dispense until it knows the time. The DS3231 keeps it across power
cuts; SNTP corrects it and writes it back. A large jump of the clock while the device is
powered does not free the daily limit. If the clock was ahead and is right only after a
restart, the schedule goes on from the current time: see
[DEVICES §8.2](../docs/DEVICES.md#82-amounts-and-limits).

## Limits of this prototype

- **Keys are compiled into the image.** Never share a built image. The factory reset erases
  limits, schedule, command ids, records, and the queue, but not the keys: erase the whole
  flash to remove them. After a reset, pair again with a new `device_id`.
- Flash is not encrypted. Anyone holding the device can read the keys.
- The web page uses plain HTTP with a password on your local network. Do not expose it.
- ESPHome does not pass the MQTT retain flag on, so a retained command is not recognised as
  such. Expiry and stored command ids still apply.
- Grams are an estimate from the calibration. A wrong calibration makes the limits wrong by
  the same ratio.
- The stored state has one layout version. A firmware that changes it starts empty, and the
  owner must send limits and the schedule again.
- Flash wear over years of use has not been measured.

## Tests

```sh
npm ci
./firmware/tests/run.sh         # rules: needs g++ and curl
./firmware/tests/host_smoke.sh  # host example: needs esphome
```

Both check every message of the device against the
[schemas](../schemas/planned/devices/).

## Licences

The files in this repository are [MIT](../LICENSE). ESPHome is not entirely: its C++
runtime is published under the **GPLv3** (the Python tools are MIT, see the
[ESPHome licence](https://github.com/esphome/esphome/blob/dev/LICENSE)). A firmware image
built from these files includes that runtime, so **the built image is subject to the
GPLv3**: whoever distributes it must meet its terms, including offering the source.
JSON handling uses [ArduinoJson](https://github.com/bblanchon/ArduinoJson) (MIT).
