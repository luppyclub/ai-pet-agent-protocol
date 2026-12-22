# AIPAP feeder firmware (ESPHome)

> **Warning: prototype, not tested on real hardware.** The logic is covered by tests on
> Linux, and the ESP32 image for the PETKIT Solo runs against the reference cloud on an
> emulated chip (QEMU) in CI. No feeder has been built or converted and run with it: Wi-Fi,
> pins, motor, sensors, and the clock module are untested.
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
| `esphome/feeder-petkit-solo.yaml` | A PETKIT Fresh Element Solo, [see below](#petkit-fresh-element-solo) |
| `esphome/feeder-host.yaml` | The same logic on Linux without hardware |
| `tests/` | Tests of the rules and a run of the host example |

## Status

| Part | Status |
| --- | --- |
| Feeder with a motor and a pulse sensor | Prototype; not tested on hardware |
| MQTT over TLS with the [reference cloud](../cloud/README.md) | [Tested in QEMU](#what-is-tested-against-the-cloud) over emulated Ethernet; not tested on a chip or over Wi-Fi |
| PETKIT Fresh Element Solo configuration | Builds in CI; never run on a Solo |
| Weighed portions (`sensing: weight`), `sensing: none` | `planned` |
| Failure reasons `motor`, `empty`, `sensor` | `planned`; every missing pulse is reported as `jam` |
| Fountain, litter box, scale, tracker | `planned` |
| Gateway that pairs devices and publishes commands | [Reference gateway](../cloud/README.md) in `cloud/` |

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

## PETKIT Fresh Element Solo

`esphome/feeder-petkit-solo.yaml` replaces the factory firmware of a Solo and reuses its
ESP32. **It has never run on a Solo.** The board facts come from two descriptions by people
who did run their own ESPHome firmware on it; none of their code is copied here:

- [Oinq/esphome-petkit-solo](https://github.com/Oinq/esphome-petkit-solo) (MIT): board
  `D4.2_1_MAIN_PCBA_V1.0`, pins, pads, time between pulses of the rotation sensor.
- [devices.esphome.io](https://devices.esphome.io/devices/petkit-fresh-element-solo-pet-feeder/)
  (its [repository](https://github.com/esphome/devices.esphome.io) is GPL-3.0): the same
  pins and two board revisions. It calls the purpose of GPIO17, 18, 19 and 33 unclear.

| GPIO | On the board | In this configuration |
| --- | --- | --- |
| 19 | Motor driver enable | On while a portion is dispensed |
| 18 | Motor forward | Switched together with GPIO19 |
| 17 | Motor reverse | Held off |
| 27 | Rotation sensor, one pulse per portion | Counts portions; 10 s without a pulse is a jam |
| 14 | Optical food sensor | A portion without a pulse reports food `low` |
| 33 | Sensor power | Always on |
| 34 | Feed button | Press: portion. 3 s: clear a jam. 15 s: erase data |
| 5 | Status LED | ESPHome status LED |
| 3 / 1 | Serial pads `WIFI_RX0` / `WIFI_TX0` | **Unverified:** I2C data / clock of a DS3231 |

Not used: the buzzer (GPIO16) and the Wi-Fi button (GPIO0, which also starts the
bootloader). Other board revisions may differ.

**The clock module is a guess.** The board has no clock with a backup cell. This
configuration turns the serial log off and puts a DS3231 on the two serial pads. Nobody has
tried it: it is unknown whether anything else on the board uses these lines, and the ESP32
boot ROM still writes to GPIO1 at every power-on (in QEMU nothing else from this image
reaches the two pads). Without the module the feeder takes its
time from the network (SNTP), and after a power cut it dispenses nothing until it gets it.
Try it without the module first.

`step_g` (grams in one portion) is not measured; 5 is a placeholder. Weigh your own food.

### Before you start

You open a mains-powered device and solder on its board. Unplug it and remove the
batteries. Use **3.3 V** serial logic only. Never connect the feeder's own power supply
while the adapter's 3.3 V wire is on the board. Read Oinq's
[flashing guide with photos](https://github.com/Oinq/esphome-petkit-solo/blob/main/docs/flashing-guide.md)
for where the screws, pads and button are.

You need a USB–UART adapter at 3.3 V, a soldering iron, and
[esptool](https://docs.espressif.com/projects/esptool/) (installed with ESPHome). Solder to
the pads on the back of the board:

| Board | Adapter |
| --- | --- |
| `WIFI_RX0` | TX |
| `WIFI_TX0` | RX |
| `GND` | GND |
| `3V3` | 3.3 V |

To enter the bootloader, hold the Wi-Fi button while you plug the adapter into USB, then
release it once esptool connects. The adapter cannot reset the chip, so repeat this before
each command.

### 1. Save the factory firmware

Do this before writing anything: it is the only way back. Read the size first (units with
4 MB and 8 MB exist), then read the whole flash twice.

```sh
esptool --port /dev/ttyUSB0 --before no-reset --after no-reset flash-id
# Use 0x400000 for 4 MB, 0x800000 for 8 MB.
esptool --port /dev/ttyUSB0 --before no-reset --after no-reset read-flash 0x0 0x800000 solo-factory-1.bin
esptool --port /dev/ttyUSB0 --before no-reset --after no-reset read-flash 0x0 0x800000 solo-factory-2.bin
sha256sum solo-factory-1.bin solo-factory-2.bin
```

Go on only if both sums are the same. Keep a copy somewhere else. The file can hold your
Wi-Fi password and the keys of your feeder: do not share it.

### 2. Pair, build, and flash

1. Start the cloud so that the feeder can reach it, and pair a device:
   [A real device on your network](../cloud/README.md#a-real-device-on-your-network).
2. Copy `esphome/secrets.example.yaml` to `esphome/secrets.yaml` and fill it in with your
   Wi-Fi and the values from pairing.
3. Build, then write the image from address 0:

```sh
esphome compile firmware/esphome/feeder-petkit-solo.yaml
esptool --port /dev/ttyUSB0 --before no-reset --after no-reset write-flash 0x0 \
  firmware/esphome/.esphome/build/aipap-feeder-solo/build/firmware.factory.bin
```

4. Unplug the adapter, then power the feeder from its own supply **without** holding the
   button. Its page is `http://aipap-feeder-solo.local/` and shows the log. Later updates
   go over Wi-Fi with `esphome run`.
5. Test with an empty bowl under supervision: send limits, give one portion, check that the
   wheel turns forward and stops after one step, then weigh a portion and set "Grams per
   pulse". Unplug at once if the motor runs on.

To try the clock, connect a DS3231 to `3V3`, `GND`, `WIFI_RX0` (SDA) and `WIFI_TX0` (SCL).
Disconnect it before you use the serial adapter again: they share the pads.

### 3. Return to the factory firmware

Disconnect the clock module, enter the bootloader, and write your backup back:

```sh
esptool --port /dev/ttyUSB0 --before no-reset --after no-reset write-flash 0x0 solo-factory-1.bin
```

These steps follow the descriptions above and were not carried out by us, including the
return to the factory firmware.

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
- Every command and event rewrites a state of about 9 KB, and the program waits for the
  flash. How long that takes on a chip has not been measured. If it exceeds 1 s while the
  motor runs, the safety timer stops the motor and the portion is reported `interrupted`.

## Tests

```sh
npm ci
./firmware/tests/run.sh         # rules: needs g++ and curl
./firmware/tests/host_smoke.sh  # host example: needs esphome
```

Both check every message of the device against the
[schemas](../schemas/planned/devices/).

## What is tested against the cloud

`tests/qemu/run.mjs` boots the Solo image on an emulated ESP32 and runs it against the
broker and gateway from [`cloud/`](../cloud/README.md). CI runs it on every pull request.
QEMU has no Wi-Fi radio, so the image as you would flash it stops there. The emulated build
differs from it: Ethernet instead of Wi-Fi, the serial log on,
no DS3231 (time comes from SNTP), and a script in place of the motor wheel and food sensor.

| Checked in QEMU | Result it expects |
| --- | --- |
| Pairing, TLS with certificate verification, per-device login | Online, with description and state |
| `feeder.feed` before limits | Rejected, `limits_unset` |
| Limits, then a portion | Done, event stored, care event signed |
| A portion above the limit | Rejected, `portion_limit` |
| Network cut, a scheduled portion during the cut | Runs on time; its events arrive once, none lost |
| Empty hopper | `feeder.food_low`, food `low` |
| Power cycle with flash storage | Limits and the queue position are kept |

**Not tested:** everything electrical (pins, motor driver, sensors, button, LED), pulse
timing, a real jam, the safety timer, the DS3231 and its wiring, Wi-Fi, updates over the
air, flashing and restoring a Solo, and how long flash writes take on a chip. In QEMU one
save of the state takes most of a minute, so the exchange runs on a build that keeps the
state in memory; only the power cycle uses flash storage, with no dispense.

To run it yourself you need a running cloud whose broker certificate names `10.0.2.2`
(add `tests/qemu/compose.qemu.yaml` to Docker Compose), ESPHome 2026.12.2,
[Espressif QEMU](https://github.com/espressif/qemu/releases), and:

```sh
export AIPAP_OWNER_TOKEN="$(docker compose -f cloud/compose.yaml exec -T gateway cat /secrets/owner-token)"
QEMU=/path/to/qemu-system-xtensa node firmware/tests/qemu/run.mjs
```

## Licences

The files in this repository are [MIT](../LICENSE). ESPHome is not entirely: its C++
runtime is published under the **GPLv3** (the Python tools are MIT, see the
[ESPHome licence](https://github.com/esphome/esphome/blob/dev/LICENSE)). A firmware image
built from these files includes that runtime, so **the built image is subject to the
GPLv3**: whoever distributes it must meet its terms, including offering the source.
JSON handling uses [ArduinoJson](https://github.com/bblanchon/ArduinoJson) (MIT).
