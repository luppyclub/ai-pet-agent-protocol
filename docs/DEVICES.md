# AIPAP Device Profile 0.2

Status: **Draft, `planned`**. A self-hosted reference gateway (`cloud/`) and virtual feeder simulator (`simulator/`) implement the feeder subset, MCP tools, and human-confirmed feed requests for local testing ([DEMO.md](DEMO.md)), and a [prototype feeder firmware](../firmware/README.md) has not been tested on real hardware. No Luppy service implements this profile yet. The JSON Schemas and examples are checked by `npm run validate`; that check does not exercise a real device.

The profile lets a pet feeder, fountain, litter box, scale, or tracker from any maker speak one open language: it keeps working without the internet, and an AI assistant or a temporary helper can use it within limits the device itself enforces. It is an optional addition to [AIPAP 0.1](../SPEC.md) and changes no 0.1 message.

Normative keywords: MUST, SHOULD, MAY (RFC 2119).

## 1. Roles

| Role | What it is | Trust and limits |
| --- | --- | --- |
| Owner | Person who pairs the device and owns the pets | May feed, set limits and the schedule, grant and revoke helper access |
| Device | Feeder, fountain, litter box, scale, or tracker | Enforces its own limits and command expiry |
| Gateway | Software the owner runs: MQTT broker plus the service that pairs devices, stores events, and checks access | The only publisher of commands. The device trusts it to state who the actor is |
| Assistant | AI agent acting for the owner or a helper | Never holds MQTT credentials. Asks the gateway; a person confirms. Cannot change limits, schedule, or access |
| Temporary helper | Pet sitter or other person with a time-limited grant | May read and feed the granted devices until the grant expires or is revoked |

Devices talk only to the gateway's broker. How people and assistants talk to the gateway (HTTP API, MCP tools) is outside this profile.

## 2. Capabilities

A device declares what it can do, not which model it is. The capability names are `feeder`, `fountain`, `litter_box`, `scale`, and `tracker`. One device MAY have several, at most one of each. This version specifies `feeder` in detail ([§8](#8-feeder)) and the others only as far as their description, state, and events ([§9](#9-other-capabilities)).

## 3. Transport and pairing

### 3.1 Transport

- MQTT 3.1.1 over TLS 1.2 or later. No plaintext listener, no anonymous access.
- The device MUST verify the broker certificate against the CA certificate it received at pairing. It MUST NOT offer a way to skip verification.
- MQTT client id and, where used, username are the `device_id`. Clean session is on. Keep-alive SHOULD be 60 seconds or less.
- Payloads are UTF-8 JSON, at most 4096 bytes, except `availability`, which is plain text.

### 3.2 Topics

All topics start with `aipap/v0/{device_id}/`. `v0` is the major version.

| Topic suffix | Publisher | QoS | Retained | Payload |
| --- | --- | --- | --- | --- |
| `availability` | Device | 1 | Yes | `online` after connecting; `offline` as the MQTT Last Will |
| `description` | Device | 1 | Yes | [description](../schemas/planned/devices/description.schema.json) |
| `state` | Device | 1 | Yes | [state](../schemas/planned/devices/state.schema.json) |
| `event` | Device | 1 | No | [event](../schemas/planned/devices/event.schema.json) |
| `event/ack` | Gateway | 1 | No | [event acknowledgement](../schemas/planned/devices/event-ack.schema.json) |
| `command` | Gateway | 1 | No | [command](../schemas/planned/devices/command.schema.json) |
| `reply` | Device | 1 | No | [reply](../schemas/planned/devices/reply.schema.json) |

The device subscribes to `command` and `event/ack`. The broker MUST restrict each device to the topics under its own `device_id`, with the publish and subscribe directions shown above.

### 3.3 Pairing

Each device MUST have its own key. The key is either a TLS client certificate with its private key, or a random password of at least 128 bits. Keys MUST NOT be shared between devices, built into a firmware image that is distributed to others, or written to logs.

1. The owner creates a device in the gateway. The gateway issues a new `device_id`, the key, the broker host and port (default 8883), and the CA certificate.
2. The owner loads these into the device over a local channel chosen by the firmware (USB, build configuration, or a local setup page). The key MUST NOT cross a network unencrypted.
3. The device connects and publishes `availability`, `description`, and `state`.
4. The owner names the device in the gateway, assigns pets to it, and sends limits and the schedule.

Unpairing revokes the key, removes the broker permissions, and disconnects the device. A factory reset erases the key, limits, schedule, stored command ids, dispense records, and event queue. Pairing again, including after a transfer to another owner, MUST issue a new `device_id` and key.

## 4. Message format

- Every JSON message carries `aipap_version` (`"0.2"`) and `device_id`. A receiver MUST ignore a message whose `device_id` differs from the one in the topic.
- `device_id`, `command_id`, actor ids, and grant ids are 8–64 characters of `A-Z a-z 0-9 _ -`. They are opaque and MUST NOT contain names, addresses, phone numbers, or email addresses.
- Timestamps are UTC in the form `2026-12-22T09:00:00Z`.
- Weights are whole grams.
- A receiver of `description`, `state`, `event`, or `reply` MUST ignore fields it does not know, so that a later minor version can add them. A device MUST reject a command with fields it does not know. The published schemas describe exactly version 0.2 and therefore allow no extra fields.

### 4.1 Description

Published on every connection and when it changes. It holds the firmware name and version and one object per capability.

Example: [description.json](../examples/planned/devices/description.json).

### 4.2 State

The current picture, published on every connection and after every change.

| Field | Meaning |
| --- | --- |
| `at` | Device time of this state; `null` when the clock is unset |
| `clock` | `ok` or `unset` |
| `events_pending` | Events not yet acknowledged |
| `events_dropped` | Events lost to a full queue since pairing |
| One object per capability | See [§8](#8-feeder) and [§9](#9-other-capabilities) |

Example: [state.json](../examples/planned/devices/state.json).

### 4.3 Events

An event records something that happened. It has `seq`, `occurred_at`, `type`, and `data`.

| Type | `data` |
| --- | --- |
| `feeder.dispensed` | `source`, `amount_g`, `measurement`; `entry_id` for a schedule; `command_id` and `actor_type` for a command |
| `feeder.skipped` | `entry_id`, `reason`: a scheduled meal that did not run |
| `feeder.failed` | `source`, `reason`, `dispensed_g` (`null` if unknown), and `entry_id` or `command_id` if any |
| `feeder.food_low` | empty |
| `config.changed` | `changed` (`limits` or `schedule`), `command_id` |
| `fountain.water_low`, `fountain.filter_due` | empty |
| `litter_box.visit` | `duration_s`, optional `weight_g` |
| `litter_box.waste_full` | empty |
| `scale.reading` | `weight_g` |
| `tracker.zone` | `zone_id`, `transition` (`enter` or `exit`) |
| `tracker.battery_low` | empty |

`occurred_at` is `null` only if the clock was unset. A device MUST NOT guess a time. An event about a condition (`food_low`, `water_low`, `filter_due`, `waste_full`, `battery_low`) is emitted once when the condition starts.

Delivery survives a gateway or network outage:

1. The device MUST store each event in non-volatile memory before sending it. `seq` starts at 1 after pairing, increases by one, and is never reused, including after a reboot.
2. The device publishes only the oldest unacknowledged event and waits. It sends that event again after reconnecting and at least every 60 seconds while connected.
3. The gateway stores the event and then publishes an [acknowledgement](../examples/planned/devices/event-ack.json) with the same `seq`. It identifies an event by `device_id` and `seq`, stores it once, and acknowledges repeats too.
4. On the acknowledgement the device deletes the event and sends the next one.

The device MUST hold at least 100 unacknowledged events. When the queue is full it drops the oldest and increments `events_dropped`. A full queue MUST NOT stop scheduled feeding.

### 4.4 Commands

| Field | Meaning |
| --- | --- |
| `command_id` | Unique per intended action. Sending the same action again reuses it |
| `type` | `feeder.feed`, `feeder.set_limits`, or `feeder.set_schedule` |
| `actor` | `type` (`owner`, `helper`, `assistant`), `id`, and `grant_id` for a helper |
| `confirmed_by` | Required for an assistant: the owner or helper who approved this exact command |
| `issued_at`, `expires_at` | When the gateway created it and when it stops being valid |
| `params` | `feed`: `amount_g`. `set_limits`: `portion_max_g`, `daily_max_g`. `set_schedule`: `timezone`, `entries` |

The gateway sets `actor` from the credential that authenticated the request, never from a value the caller supplies. It publishes commands without the retain flag and SHOULD set `expires_at` 60 seconds after publishing.

The device processes a command in this order and stops at the first failing check:

1. Not JSON, over 4096 bytes, no usable `command_id`, or another `device_id`: ignore. A device that can see the MQTT retain flag SHOULD also ignore retained commands.
2. A `command_id` it has already answered: publish the stored reply again and do nothing else. One that is still executing: ignore.
3. Unknown `aipap_version` major or `type`: `unsupported`.
4. Actor rules: a helper or assistant sending anything except `feeder.feed`, or an assistant without `confirmed_by`: `not_allowed`.
5. Missing, unknown, or malformed fields: `invalid`.
6. Clock unset: `clock_unset`.
7. Current time at or after `expires_at`: `expired`.
8. `expires_at` more than 10 minutes ahead of the device clock: `expiry_too_far`.
9. Checks of the command type ([§8](#8-feeder)).

The device MUST keep each answered `command_id` with its reply in non-volatile memory until `expires_at` has passed, and at least the last 32 whatever their age. If it cannot store a new one without dropping an unexpired one, it rejects the command with `busy` and does not store it. It MUST store the `command_id` before a motor or other actuator moves.

### 4.5 Replies

One reply per command, sent when the outcome is known.

| `status` | Meaning |
| --- | --- |
| `done` | Carried out. A feed reply includes `dispensed_g` |
| `rejected` | Nothing happened; `reason` says why |
| `failed` | Started and did not finish; `reason` says why, `dispensed_g` is `null` if unknown |

`reason` values: `invalid`, `unsupported`, `not_allowed`, `clock_unset`, `expired`, `expiry_too_far`, `limits_unset`, `fault`, `busy`, `below_step`, `portion_limit`, `daily_limit`, `above_ceiling`, `schedule_invalid` (rejections) and `jam`, `motor`, `empty`, `sensor`, `interrupted` (failures).

Replies are not queued. A gateway that gets no reply MUST treat the outcome as unknown: it MAY send the same command with the same `command_id` again before it expires, and it learns of dispensed food from the events. It MUST NOT retry with a new `command_id` without a new decision by a person.

## 5. Safety rules

A conforming device and gateway MUST follow all of these.

1. **Offline schedule.** The schedule is stored in the device and runs without the gateway or the internet.
2. **Own clock.** The device keeps time across power loss without a network (battery-backed real-time clock or equivalent) and synchronizes it with NTP when it can. It never takes time from a command. With an unset clock it does not dispense, and it reports `clock: "unset"`.
3. **Limits in the device.** The device checks the portion limit and the daily limit for every dispense, from any source. The cloud and the gateway may check too but are not relied on.
4. **Expiry and replay.** Every command has an id and an expiry. A repeated command does not feed twice; an expired one does not run.
5. **Assistant commands.** They are marked `assistant`, need a person's confirmation, and cannot change limits, schedule, or access.
6. **Helper access.** It has an expiry and can be revoked.
7. **Own key and TLS.** Every device has its own key and connects only over TLS with certificate verification.
8. **Fail safe.** A lost network, a full queue, or a bad message never causes extra food to be dispensed.

## 6. Temporary helper access

The gateway holds grants; devices do not store them.

| Field | Meaning |
| --- | --- |
| `grant_id` | Identifier sent in commands |
| `helper_id` | Who received access |
| `principal_type` | `helper` (default) or `assistant` |
| `device_ids` | Only these devices are visible |
| `actions` | `read`, `feed` (helpers); `read`, `feed_request` (assistants — never direct `feed`) |
| `not_before`, `expires_at` | Validity window; `expires_at` is mandatory |
| `revoked_at` | Set when the owner revokes |

The gateway MUST check the grant on every request. After revocation or expiry it MUST refuse reads and feeds immediately and publish no further command for that grant. A command's `expires_at` MUST NOT be later than the grant's. A command already published before a revocation stays valid until its own expiry, which is why command lifetimes are short.

## 7. Assistant access

The gateway stores an assistant's feeding request as pending and publishes a command only after the owner, or a helper with `feed`, confirms that device and amount through a channel the assistant cannot operate. One confirmation produces at most one `command_id`. An assistant's access is never broader than that of the person it acts for.

## 8. Feeder

### 8.1 Description and state

| Description field | Meaning |
| --- | --- |
| `step_g` | Smallest amount the mechanism dispenses |
| `ceiling` | `portion_max_g` and `daily_max_g` fixed in firmware; no command can raise them |
| `schedule_max_entries` | 1–16 |
| `sensing` | `none` (runs the motor), `motor` (detects rotation or stall), `weight` (measures food) |

| State field | Meaning |
| --- | --- |
| `limits` | Owner-set `portion_max_g` and `daily_max_g`, or `null` |
| `used_g` | Food counted against the daily limit in the last 24 hours |
| `schedule` | Stored schedule, or `null` |
| `food` | `ok`, `low`, `empty`, `unknown` |
| `fault` | `null`, `jam`, `motor`, `sensor` |

### 8.2 Amounts and limits

- A new feeder has no limits and MUST NOT dispense until the owner sets them (`limits_unset`).
- A requested `amount_g` above `portion_max_g` is rejected with `portion_limit`. It is never trimmed to fit.
- The amount is then rounded **down** to a multiple of `step_g`. If that is zero: `below_step`.
- The daily limit covers any rolling 24 hours: everything counted in the last 24 hours plus the new amount MUST NOT exceed `daily_max_g`, else `daily_limit`. One exception keeps a daily schedule from blocking itself: when checking a scheduled entry, the previous run of that same entry is ignored if it is more than 22 hours old.
- Before the motor starts, the device records the time and the rounded amount in non-volatile memory. That record counts in full even if dispensing fails. Records stamped later than the current time (after a clock correction) still count. If another record cannot be stored: `busy`.
- A jump of the clock MUST NOT shorten the window. While the device is powered it MUST compare the clock with a timer that cannot jump, and when they disagree (a wrong NTP answer, a corrected clock) move its stored times by the difference, so that their age stays the same. This covers dispense records, the last run of each schedule entry, and how long command ids are kept. Time spent without power can only be measured by the battery-backed clock: a wrong time that first appears after a restart without such a reading cannot be detected.
- A clock that was ahead may be right only after a restart, with no jump to measure. At the first valid time after a restart, the device MUST look for stored times more than one hour ahead of the clock. It restamps those dispense records with the current time, so that they count for another 24 hours, except records that were already 24 hours older than the newest of them: these stay expired. The time of a stored command id that is ahead becomes the current time. For the schedule see §8.4. Differences of up to one hour are left as they are.
- With `sensing: "weight"` the event says `measurement: "weighed"` and `amount_g` is the measured amount; record the larger of the requested and measured amounts against the limit. Otherwise `measurement` is `calibrated`: an estimate from the owner's calibration, which the firmware MUST let the owner check and adjust on the device.
- `dispensed` means food left the hopper. It does not mean the pet ate it.

A physical button, if present, is a dispense like any other: it gives a firmware-defined amount no larger than `portion_max_g`, obeys both limits, and emits `feeder.dispensed` with `source: "button"`.

### 8.3 Commands

`feeder.feed` checks, in order: `limits_unset`; `fault` (a fault is present); `busy` (already dispensing); `portion_limit`; `below_step`; `daily_limit`.

A fault clears when the firmware detects that its cause is gone or after a physical action on the device, never by a command.

`feeder.set_limits` (owner only) replaces both limits. Rejections: `invalid` if `portion_max_g` is greater than `daily_max_g` or smaller than `step_g`; `above_ceiling` if either exceeds the ceiling. Lowering limits does not delete the schedule; entries that no longer fit are skipped.

`feeder.set_schedule` (owner only) replaces the whole schedule. An empty `entries` list turns scheduled feeding off. Rejections, in order: `limits_unset`; `schedule_invalid` (more entries than `schedule_max_entries`, or a repeated `entry_id`); `portion_limit` (an entry above the portion limit); `below_step`; `daily_limit` (the rounded entries together exceed the daily limit).

Both send `config.changed` after they succeed.

### 8.4 Schedule

An entry is `entry_id`, a local `time` (`HH:MM`), and `amount_g`; it repeats every day. `timezone` is a [POSIX TZ string](https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap08.html).

- Each entry runs at most once per local date, and not again within an hour of its previous run, so that a clock correction around midnight cannot repeat it. The device records the run before the motor starts.
- A time skipped by a daylight-saving change runs right after the gap; a repeated time runs the first time only.
- If an entry could not start on time (power off, another dispense running), it runs when possible within 15 minutes. After that it is not caught up, and the device emits `feeder.skipped` with `missed` or `busy`. At most one such event is emitted per entry after an outage.
- Times that passed before the schedule was stored are ignored.
- If at the first valid time after a restart the last run of an entry, or the time the schedule was stored, is more than one hour ahead of the clock (§8.2), the device forgets the last run of that entry and treats the schedule as stored now: today's passed times are not caught up, later ones run. Up to one hour, the rule above still applies. The device cannot tell this from a clock that is wrongly behind after a restart: then a meal already served can be served again, within the limits.
- A scheduled meal blocked by a limit or fault is skipped and reported, not reduced and not retried. Food given remotely or by button counts, so it can cause a later scheduled meal to be skipped.

### 8.5 Failed and interrupted dispensing

If a dispense does not finish (jam, motor, empty hopper, sensor), the device stops the motor, sets `fault` where the cause persists, emits `feeder.failed`, and sends a `failed` reply for a command. It does not retry by itself, and a failed schedule entry counts as run for that date.

The motor MUST stop within a bounded time even if the main program is blocked, for example by a firmware update. A device that had to stop it this way no longer knows how much came out: it ends the dispense as interrupted, emits `feeder.failed` with `reason: "interrupted"` and `dispensed_g: null`, sends a `failed` reply for a command, does not set `fault`, and does not run that command or entry again. The requested amount stays counted.

If power is lost while the motor runs, after restart the device does not run that command or entry again. It emits `feeder.failed` with `reason: "interrupted"` and `dispensed_g: null`, and stores a `failed` reply for the command.

### 8.6 Examples

| Message | File |
| --- | --- |
| Feed by owner, assistant, helper | [command-feed.json](../examples/planned/devices/command-feed.json), [command-feed-assistant.json](../examples/planned/devices/command-feed-assistant.json), [command-feed-helper.json](../examples/planned/devices/command-feed-helper.json) |
| Set limits, set schedule | [command-set-limits.json](../examples/planned/devices/command-set-limits.json), [command-set-schedule.json](../examples/planned/devices/command-set-schedule.json) |
| Replies | [reply-done.json](../examples/planned/devices/reply-done.json), [reply-rejected.json](../examples/planned/devices/reply-rejected.json) |
| Events | [event-dispensed.json](../examples/planned/devices/event-dispensed.json), [event-skipped.json](../examples/planned/devices/event-skipped.json) |
| Commands that MUST be refused | [examples/planned/devices/invalid/](../examples/planned/devices/invalid/) |

JSON Schema rejects malformed commands: zero grams, no expiry, an assistant changing limits or acting without confirmation, a helper without a grant. It cannot compare a command with the device's limits or clock, so `feed-over-portion`, `feed-over-daily`, and `feed-expired` are schema-valid and are rejected by the device rules. `scripts/validate.mjs` checks them against [state.json](../examples/planned/devices/state.json) with device time `2026-12-22T09:00:05Z`.

## 9. Other capabilities

These have no commands in 0.2. Examples: [description-multi.json](../examples/planned/devices/description-multi.json), [state-multi.json](../examples/planned/devices/state-multi.json).

| Capability | Description | State | Events |
| --- | --- | --- | --- |
| `fountain` | `water_sensor` | `water`, `pump` | `fountain.water_low`, `fountain.filter_due` |
| `litter_box` | `waste_sensor`, `weight_sensor` | `waste` | `litter_box.visit`, `litter_box.waste_full` |
| `scale` | `resolution_g` | `weight_g` or `null` | `scale.reading` |
| `tracker` | `position` | `battery_pct`, `position` or `null` | `tracker.zone`, `tracker.battery_low` |

How tracker zones are defined is not specified in 0.2.

A tracker position and pet weights are sensitive. The gateway MUST NOT give a position to assistants or helpers unless the owner grants that separately, and MUST apply [SPEC §18](../SPEC.md#18-privacy-defaults) to what assistants receive.

## 10. Care event log

[SPEC §15](../SPEC.md#15-care-event-log) requires `duration_minutes` and an Ed25519 signature. A feeder has neither a duration to report nor, in this profile, a signing key of that kind. The gateway therefore creates and signs the care event. This needs no change to the [care event schema](../schemas/planned/care-event.schema.json).

The gateway creates a `feeding` care event for each stored `feeder.dispensed` event when exactly one pet is assigned to the device. With no pet or several pets it creates none, because the device cannot tell which pet will eat. Skipped and failed dispenses create none either.

| Care event field | Value |
| --- | --- |
| `event_id` | `dev:{device_id}:{seq}`, so a repeat delivery adds nothing |
| `pet_id` | The assigned pet |
| `type` | `feeding` |
| `occurred_at` | From the device event |
| `duration_minutes` | `0`: a dispense is a moment, not an activity |
| `author` | `role: "device"`, `id`: the `device_id`, `kid`: the gateway key that signed |
| `payload` | `observation: "food_dispensed"`, `source`, `amount_g`, `measurement`, and `command_id`, `actor_type` if present |
| `signature` | By the gateway |

The signature says that this gateway received this from a device authenticated with its own key. It is not a signature by the device.

SPEC 0.1 does not yet define which bytes are signed. For these events: serialize the event without `signature` using the [JSON Canonicalization Scheme (RFC 8785)](https://www.rfc-editor.org/rfc/rfc8785), sign with Ed25519, and write `ed25519:` followed by the unpadded base64url signature. The public key MUST be resolvable by `kid`.

Example: [care-event-feeding.json](../examples/planned/devices/care-event-feeding.json). Its signature is a placeholder.

## 11. Relation to Matter and Home Assistant

[Matter](https://csa-iot.org/all-solutions/matter/) is a general smart-home standard for discovering and controlling devices. On 2026-12-22 the device type files in the [connectedhomeip data model](https://github.com/project-chip/connectedhomeip/tree/master/data_model) (folder `1.7`) listed no pet feeder, pet fountain, or litter box. This profile covers what those devices need around pet care: portion and daily limits enforced on the device, a schedule that works offline, expiring commands, confirmation for assistants, time-limited helper access, and a link to a care history. It does not replace Matter.

[Home Assistant](https://www.home-assistant.io/integrations/mqtt/) is a home automation platform that can discover MQTT devices. An AIPAP device is not discovered by it automatically: its topics and payloads differ from Home Assistant discovery messages. A gateway bridge that publishes those messages is `planned`. Such a bridge would be one more client of the gateway, subject to the same actor and confirmation rules.

## 12. Limits of this design

- Device limits bound what remote software can dispense, but whoever controls the gateway can send commands marked `owner`, including new limits up to the firmware ceiling.
- Anyone with physical access to a device can read or replace its firmware unless the hardware prevents it.
- A device is not a guarantee that a pet is fed. Food can run out, jam, or go uneaten, and hardware can fail.
- Firmware updates, calibration procedure, local setup screens, and the gateway's API are not specified here.

## 13. Bridged devices (not conformant)

Existing vendor devices that already run locally through third-party projects such as [petlibro-local](https://github.com/smcneece/petlibro-local) (MIT) may be exposed in the gateway as **read-only bridged devices**. The gateway does not replace `petlibro-local`; it passively subscribes to the local MQTT broker's `post` topics for supported dry-grain Petlibro feeders (`PLAF103`, `PLAF301`, `PLAF108`, `PLAF203`) as documented in `petlibro-local`'s `docs/mqtt-protocol.md`.

Such a device is **bridged, not conformant** and MUST be marked with `conformance: "bridged, not conformant"`, `bridged: true`, and `read_only: true` in its device description, state, and gateway responses because it does not satisfy the mandatory rules in [§5](#5-safety-rules):

- **Transport and keys.** Petlibro devices use plaintext MQTT on port 1883 without TLS and without per-device keys.
- **No device-side AIPAP limits or expiry.** Vendor firmware does not enforce AIPAP portion/daily limits or expiring replay-safe commands.
- **Units.** Vendor `GRAIN_OUTPUT_EVENT` reports portions (`actualGrainNum`), not grams. `amount_g` stays `null` unless the operator explicitly configures a calibration factor (`gramsPerPortion`).
- **Read-only.** Feed and configuration commands (`POST /v1/devices/{id}/commands`, MCP `feed_request`, and `feed_requests/{id}/confirm`) are rejected with `not_allowed`. The bridge never publishes to vendor `sub` topics.
- **No device-authenticated care events.** Because the feeder is not authenticated with a per-device key over TLS, the gateway does not sign `care_events` for bridged events (see [§10](#10-care-event-log)).
- **Deduplication.** Completed `GRAIN_OUTPUT_EVENT` messages (`finished: true`, `actualGrainNum > 0`) are stored once in the gateway event log using a persistent deduplication key (`msgId` when present). Messages carrying `linkId` are ignored.
- **Availability watchdog.** A bridged device is marked `offline` after 5 minutes without messages (including after a gateway restart), matching `petlibro-local`'s 300 s watchdog.

No `petkit-local` (GPL-3.0) code is used or copied.

Status: **not tested on real Petlibro hardware**. Verification covers automated tests built from the messages documented in `petlibro-local`.
