# Self-hosted AIPAP Cloud & Virtual Feeder

Status: **Draft reference implementation (`planned` protocol 0.2)**. Runs locally for testing the [AIPAP Device Profile 0.2](../docs/DEVICES.md) without hardware. Not deployed to any Luppy server. The [prototype feeder firmware](../firmware/README.md) has run against it only on an emulated chip. See the [10-minute demo](../docs/DEMO.md) to try the cloud, virtual feeder, and MCP assistant end to end.

## What is included

- **Eclipse Mosquitto 2.0** (`eclipse-mosquitto:2.0`, EPL-2.0 / EDL-1.0) with TLS 1.2+ only, no anonymous access, and the Dynamic Security Plugin enforcing per-device topic ACLs.
- **TypeScript gateway** (`cloud/gateway/`) using Node.js 22+ built-in `node:sqlite`, `node:http`, and `mqtt`. Pairs devices, validates messages against `schemas/planned/devices/`, stores events (deduplicated by `device_id` + `seq`) and latest state, signs `feeding` care events with Ed25519 (RFC 8785 JCS) when a single pet is assigned, and manages time-limited revocable helper grants.
- **Virtual feeder simulator** (`simulator/`) following `docs/DEVICES.md` §4.3, §4.4, §4.5, §5, and §8 (including offline POSIX TZ schedule, command check order, replay protection, expiry, limits, durable event queue, and both `busy` conditions).

## Security defaults

- **No ports are exposed externally by default.** `compose.yaml` keeps both Mosquitto and the gateway on the internal Docker Compose network only.
- **No default passwords or tokens exist.** On first start, the `init` container generates a local CA, a broker TLS certificate, a random MQTT password for the gateway, and a random owner bearer token into private Docker volumes. Generated secrets are never printed to container logs.

## Quick start (one command)

Start Mosquitto, the gateway, and an auto-paired virtual feeder:

```sh
docker compose -f cloud/compose.yaml --profile simulator up -d --build
```

Check health:

```sh
docker compose -f cloud/compose.yaml ps
```

Read your generated owner token (keep it private):

```sh
TOKEN=$(docker compose -f cloud/compose.yaml exec -T gateway cat /secrets/owner-token)
```

Optional: bind the gateway HTTP API (`127.0.0.1:8080`) and MQTT broker (`127.0.0.1:8883`) to localhost only:

```sh
docker compose -f cloud/compose.yaml -f cloud/compose.localhost.yaml --profile simulator up -d --build
```

To supply your own secrets instead of generating them, copy `cloud/.env.example` to `cloud/.env` and fill in `AIPAP_OWNER_TOKEN` (24+ chars) and `AIPAP_BROKER_PASSWORD`.

To control the base URL emitted in `confirm_url` and gateway logs, set `AIPAP_PUBLIC_URL` (empty by default in `compose.yaml`; set to `http://127.0.0.1:${AIPAP_HTTP_PORT:-8080}` in `compose.localhost.yaml`).

## A real device on your network

The broker certificate must name the address a device connects to, and the broker must
listen there. `compose.lan.yaml` does both for one address of your computer; the HTTP API
stays on localhost. Run it without the simulator, with your own LAN address:

```sh
export AIPAP_LAN_IP=192.168.1.10
docker compose -f cloud/compose.yaml -f cloud/compose.localhost.yaml -f cloud/compose.lan.yaml up -d --build
```

Pair the device. The reply holds its `device_id`, `password`, and `ca_cert`, and the
password is shown only once. For the [firmware](../firmware/README.md) these are
`device_id`, `mqtt_password`, and `mqtt_ca_certificate` in `secrets.yaml`, and
`mqtt_broker` is the LAN address.

```sh
TOKEN=$(docker compose -f cloud/compose.yaml exec -T gateway cat /secrets/owner-token)
curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Kitchen feeder"}' http://127.0.0.1:8080/v1/devices
```

A new address issues a new broker certificate from the same CA; devices keep the CA they
have but need the new address. Keep the port closed to the internet.

## HTTP API

All endpoints except `GET /health` and `GET /v1/keys/{kid}` require `Authorization: Bearer <token>`.

| Method & path | Who | Purpose |
| --- | --- | --- |
| `GET /health` | Any | Liveness and MQTT connection status |
| `GET /v1/keys/{kid}` | Any | Ed25519 public key (JWK and PEM) for verifying care events |
| `POST /v1/devices` | Owner | Pair a device; returns opaque `device_id`, 256-bit `password`, broker URL, and CA cert |
| `GET /v1/devices` | Owner, Helper | List devices (helpers see only devices in their active grant) |
| `GET /v1/devices/{id}` | Owner, Helper | Device description, latest state, and availability (`404` for foreign devices) |
| `DELETE /v1/devices/{id}` | Owner | Unpair a device and revoke its broker account and ACL role |
| `PUT /v1/devices/{id}/pets` | Owner | Assign pet IDs (`{ "pet_ids": ["..."] }`) for care event generation |
| `GET /v1/devices/{id}/events` | Owner, Helper | Stored events ordered by `seq` (`?since_seq=0&limit=100`) |
| `GET /v1/devices/{id}/care-events` | Owner | Signed `feeding` care events (created only when exactly one pet is assigned) |
| `POST /v1/devices/{id}/commands` | Owner, Helper | Publish a command (`actor` is always derived from the bearer token) |
| `GET /v1/devices/{id}/commands/{cmdId}` | Owner, Helper | Command status and device reply |
| `POST /v1/grants` | Owner | Create a temporary helper (`read`/`feed`) or assistant (`read`/`feed_request`) grant (`principal_type`, `helper_id`, `device_ids`, `actions`, `expires_at`) |
| `GET /v1/grants` | Owner | List grants (token hashes are never returned) |
| `DELETE /v1/grants/{grantId}` | Owner | Immediately revoke a helper or assistant grant |
| `POST /mcp` | Assistant only | Stateless MCP Streamable HTTP endpoint exposing `devices_list`, `device_status`, `events_list`, `feed_request`, and `feed_request_status` (owner and helper tokens are rejected with `403` so the assistant cannot confirm its own requests) |
| `POST /v1/confirm-sessions` | Owner, Helper (`feed`) | Issue a single-use browser sign-in link (`login_url`, valid 2 min) for the confirmation UI; never accessible to assistants |
| `GET /v1/feed-requests` | Owner, Helper (`feed`) | List pending and past assistant feed requests (includes `outcome`, `reply`, `command_status_url`; code hashes are never returned) |
| `GET /v1/feed-requests/{id}` | Owner, Helper (`feed`) | Inspect one assistant feed request |
| `POST /v1/feed-requests/{id}/confirm` | Owner, Helper (`feed`), or one-time code | Approve a pending feed request once and wait up to 5 s for the device reply (`200` with `outcome`/`reply`, or `202` with `confirm_url` and `command_status_url` if still waiting) |
| `POST /v1/feed-requests/{id}/deny` | Owner, Helper (`feed`), or one-time code | Deny a pending feed request |
| `GET /confirm`, `POST /confirm/login`, `POST /confirm/logout`, `GET /confirm/sign-in/{ticket}` | Human (session cookie or token) | Browser sign-in (revocable 12 h `HttpOnly; SameSite=Strict; Path=/confirm` cookie) and pending feed request inbox |
| `GET / POST /confirm/{id}` | Human (session cookie, token, or one-time code) | Browser confirmation page for a pending assistant feed request (one-click when signed in; shows latest device reply on refresh) |

MCP cannot change limits, schedules, devices, or grants. Read-only tokens cannot call `feed_request`. Confirmation is single-use and the one-time code is never returned to the MCP client (it is logged by the gateway for operator use). See [`docs/DEMO.md`](../docs/DEMO.md) for a step-by-step walkthrough.

### Try it (with `cloud/compose.localhost.yaml` enabled)

```sh
# List devices and get the virtual feeder ID
DEVICE_ID=$(curl -sf -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8080/v1/devices | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.devices[0].device_id)")

# Set limits (required before feeding)
curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"feeder.set_limits","params":{"portion_max_g":40,"daily_max_g":120}}' \
  "http://127.0.0.1:8080/v1/devices/$DEVICE_ID/commands"

# Feed 20 g
curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"feeder.feed","params":{"amount_g":20}}' \
  "http://127.0.0.1:8080/v1/devices/$DEVICE_ID/commands"

# Inspect stored events
curl -sf -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8080/v1/devices/$DEVICE_ID/events"
```

## Delete all data

Stop all containers and remove every volume (database, events, TLS CA/certs, secrets, broker state, and simulator state):

```sh
docker compose -f cloud/compose.yaml --profile simulator down -v
```

If you also created `cloud/.env`, remove it manually: `rm -f cloud/.env`.

## Run tests locally (without Docker)

```sh
npm --prefix simulator ci && npm --prefix simulator run build && npm --prefix simulator test
npm --prefix cloud/gateway ci && npm --prefix cloud/gateway run build && npm --prefix cloud/gateway test
```

## Optional Petlibro local bridge (read-only, bridged, not conformant)

Feeders already pointed at a local MQTT broker with [petlibro-local](https://github.com/smcneece/petlibro-local) (MIT) can be exposed passively in the gateway by setting `AIPAP_PETLIBRO_BROKER_URL` (for example `mqtt://<broker-lan-ip>:1883` on a trusted local network; avoid `127.0.0.1` under Compose because it points to the gateway container itself). The bridge is disabled by default.

- **Read-only.** Subscribes only to documented `heart/post` and `event/post` topics for `PLAF103`, `PLAF301`, `PLAF108`, and `PLAF203`. Never publishes to the vendor broker.
- **Marked `bridged, not conformant`.** Plaintext MQTT (port 1883) and vendor firmware do not meet the mandatory rules in [`docs/DEVICES.md`](../docs/DEVICES.md) §5 and §13. All commands (`POST /v1/devices/{id}/commands`, MCP `feed_request`, and feed request confirmations) are rejected with `not_allowed`.
- **Optional calibration.** Petlibro reports portions (`actualGrainNum`), not grams; leave `AIPAP_PETLIBRO_GRAMS_PER_PORTION` unset to keep `amount_g: null` alongside `portions`.
- **Not tested on real Petlibro hardware.** Verified only with automated tests using messages documented in `petlibro-local`. No `petkit-local` (GPL-3.0) code is included.

Optional environment variables: `AIPAP_PETLIBRO_BROKER_URL`, `AIPAP_PETLIBRO_USERNAME`, `AIPAP_PETLIBRO_PASSWORD` / `AIPAP_PETLIBRO_PASSWORD_FILE`, `AIPAP_PETLIBRO_SERIALS` (comma-separated allowlist), `AIPAP_PETLIBRO_GRAMS_PER_PORTION`. The native AIPAP broker (`AIPAP_BROKER_URL`) always requires `mqtts://`.
