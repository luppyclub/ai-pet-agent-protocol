# 10-Minute Demo: Cloud, Virtual Feeder, and AI Assistant (MCP)

Status: **Draft reference implementation (`planned` protocol 0.2)**. Everything runs locally on your machine with a virtual feeder simulator — no hardware and no Luppy servers required.

In this walkthrough you will:

1. Start the self-hosted MQTT broker, gateway, and virtual feeder.
2. Configure safety limits and dispense one meal.
3. Give an AI assistant a scoped MCP token (`read` + `feed_request`).
4. Ask your assistant *"Did the cat eat today?"* (using `events_list`).
5. Let the assistant request a meal and approve it once as a human.

## Prerequisites

- Docker with Compose (`docker compose version`)
- `curl` and `node` (Node.js 22+)
- Optional: any MCP client that supports Streamable HTTP with a bearer token header, for example [Claude Code](#connect-claude-code)

## 1. Start the cloud and virtual feeder (~2 min)

From the repository root, start Mosquitto (TLS 1.2+), the gateway, and the auto-paired virtual feeder bound to `127.0.0.1` only:

```sh
docker compose -f cloud/compose.yaml -f cloud/compose.localhost.yaml --profile simulator up -d --build --wait
```

Grab your generated owner bearer token (keep it private):

```sh
TOKEN=$(docker compose -f cloud/compose.yaml exec -T gateway cat /secrets/owner-token)
```

Verify the virtual feeder is online and note its `device_id`:

```sh
DEVICE_ID=$(curl -sf -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8080/v1/devices \
  | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.devices[0].device_id)")
echo "$DEVICE_ID"
```

## 2. Set limits and dispense a morning meal (~2 min)

A new feeder refuses to dispense until the owner sets limits (`limits_unset`). Set a 40 g portion limit and a 120 g daily limit:

```sh
curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"feeder.set_limits","params":{"portion_max_g":40,"daily_max_g":120}}' \
  "http://127.0.0.1:8080/v1/devices/$DEVICE_ID/commands"
```

Trigger a 20 g feeding as the owner so there is an event to query:

```sh
curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"feeder.feed","params":{"amount_g":20}}' \
  "http://127.0.0.1:8080/v1/devices/$DEVICE_ID/commands"
```

## 3. Issue a scoped assistant token (~1 min)

Create an assistant grant that can read devices/events and **request** a feed (`feed_request`), but cannot send commands directly or change limits, schedules, or grants:

```sh
EXPIRES=$(node -e "console.log(new Date(Date.now() + 3600_000).toISOString().slice(0,19) + 'Z')")

ASSISTANT_TOKEN=$(curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"helper_id\":\"agt_demo_0001\",\"principal_type\":\"assistant\",\"device_ids\":[\"$DEVICE_ID\"],\"actions\":[\"read\",\"feed_request\"],\"expires_at\":\"$EXPIRES\"}" \
  http://127.0.0.1:8080/v1/grants \
  | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.token)")
```

## 4. Connect an MCP assistant and ask "Did the cat eat today?" (~3 min)

Point any Streamable HTTP MCP client at:

- URL: `http://127.0.0.1:8080/mcp`
- Header: `Authorization: Bearer <ASSISTANT_TOKEN>`

The gateway exposes five MCP tools:

- `devices_list` — list accessible devices (location fields omitted)
- `device_status` — inspect one device's description and state
- `events_list` — query events (`since`, `since_seq`, `type`, `limit`; `tracker.zone` omitted)
- `feed_request` — create a **pending** feeding request that waits for human confirmation (amounts above the device's known limits are rejected immediately)
- `feed_request_status` — check the fate of a request created with this assistant token (`pending_confirmation`, `denied`, `expired`, `sent`, `unknown`, `done`, `rejected`, or `failed`)

### Connect Claude Code

In the shell where you set `ASSISTANT_TOKEN` in step 3, work in an empty folder. The config file holds only a reference to the variable, not the token:

```sh
mkdir aipap-assistant && cd aipap-assistant

cat > aipap.mcp.json <<'EOF'
{"mcpServers":{"aipap":{"type":"http","url":"http://127.0.0.1:8080/mcp","headers":{"Authorization":"Bearer ${ASSISTANT_TOKEN}"}}}}
EOF

export ASSISTANT_TOKEN
claude -p "Did the cat eat today?" \
  --mcp-config aipap.mcp.json --strict-mcp-config --tools "" \
  --allowedTools "mcp__aipap__devices_list,mcp__aipap__device_status,mcp__aipap__events_list,mcp__aipap__feed_request,mcp__aipap__feed_request_status"
```

- `--mcp-config` loads the gateway, and `--strict-mcp-config` skips your other MCP servers.
- `--tools ""` removes the built-in tools. Keep it: with a shell on this machine the assistant could read the owner token and confirm its own requests.
- `--allowedTools` lets the four gateway tools run without a permission prompt.

Each `claude -p` call is a new conversation. The flags are described in the Claude Code [CLI reference](https://code.claude.com/docs/en/cli-reference), the config format in [its MCP guide](https://code.claude.com/docs/en/mcp). Tested with Claude Code 2.1.358.

### The same calls with `curl`

To test the same call directly with `curl`, first list the tools:

```sh
curl -sf -X POST http://127.0.0.1:8080/mcp \
  -H "Authorization: Bearer $ASSISTANT_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Now query today's `feeder.dispensed` events (what the assistant calls when you ask *"Did the cat eat today?"*):

```sh
TODAY=$(date -u +%Y-%m-%dT00:00:00Z)

curl -sf -X POST http://127.0.0.1:8080/mcp \
  -H "Authorization: Bearer $ASSISTANT_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"events_list\",\"arguments\":{\"device_id\":\"$DEVICE_ID\",\"type\":\"feeder.dispensed\",\"since\":\"$TODAY\"}}}"
```

**Important honesty note:** a `feeder.dispensed` event means food left the hopper. It does not prove the pet ate it (`docs/DEVICES.md` §8.2). An assistant should report *"20 g was dispensed at <time> (cannot confirm it was eaten)"*.

## 5. Request a feed and confirm it once as a human (~2 min)

Ask the assistant to request a 15 g feeding. With Claude Code, run the command from step 4 with `"Please give the cat 15 g"`: the answer contains a confirmation link, and the request id is the last part of it. Or make the same call with `curl`:

```sh
REQ_ID=$(curl -sf -X POST http://127.0.0.1:8080/mcp \
  -H "Authorization: Bearer $ASSISTANT_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"feed_request\",\"arguments\":{\"device_id\":\"$DEVICE_ID\",\"amount_g\":15,\"reason\":\"Afternoon snack\"}}}" \
  | node -e "const r = JSON.parse(require('fs').readFileSync(0,'utf8')); const p = JSON.parse(r.result.content[0].text); console.log(p.request_id)")
echo "Pending request: $REQ_ID"
```

Check the device state — **no food has been dispensed yet** (`used_g` is still `20`):

```sh
curl -sf -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8080/v1/devices/$DEVICE_ID" \
  | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log('used_g =', d.state.feeder.used_g)"
```

Sign your browser in once so you do not have to paste the owner token or look up one-time codes for every request. Either mint a single-use sign-in link from the shell where you set `TOKEN`:

```sh
curl -sf -X POST -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8080/v1/confirm-sessions \
  | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).login_url)"
```

Open that link in your browser (it sets a revocable 12-hour `HttpOnly` session cookie and opens `/confirm`, listing pending requests). Then approve a request using either channel:

- **Browser page (signed in):** open `http://127.0.0.1:8080/confirm/$REQ_ID` (or click **Review** from `/confirm`) and click **Confirm feed** — no token or log lookup needed. If you have not signed in yet, the page also lets you paste your owner token once (with **Keep this browser signed in** checked) or enter the one-time code from gateway logs. After confirming, the page shows the device's answer; refreshing it later shows the latest reply too.
- **One-time code or owner token via CLI:**

```sh
docker compose -f cloud/compose.yaml logs gateway | grep "$REQ_ID"
# Copy the value after code=
curl -sf -X POST -H "Content-Type: application/json" \
  -d '{"code":"<ONE_TIME_CODE>"}' \
  "http://127.0.0.1:8080/v1/feed-requests/$REQ_ID/confirm"
```

The CLI call waits up to 5 seconds for the device's reply. If the feeder answers in time, it returns `200 OK` with `outcome` (`done`, `rejected`, or `failed`), `reply`, and `message`. If no reply arrives yet, it returns `202 Accepted` with `outcome: "sent"`, `confirm_url` (readable in a browser without a token), and `command_status_url` (`GET /v1/devices/$DEVICE_ID/commands/<command_id>`, requires an owner or helper token).

The assistant can check the same outcome with `feed_request_status` (`request_id`), including when the device refused the command. Requests above the device's known portion or rolling 24-hour limits are rejected immediately by `feed_request` before asking a human.

Running the confirmation a second time returns `409 Conflict` and sends no extra command. The command that ran is marked `actor.type: "assistant"` and `confirmed_by.type: "owner"`, and the virtual feeder still checks its own portion and daily limits.

**Security note:** in a real setup, do not give the assistant shell or Docker access on the same host as the gateway. A process with host shell access can read `/secrets/owner-token` and the gateway logs (including one-time confirmation codes), bypassing the human-confirmation boundary.

## 6. Clean up

Stop all containers and delete all generated volumes, keys, and events:

```sh
docker compose -f cloud/compose.yaml -f cloud/compose.localhost.yaml --profile simulator down -v
```

## Read-only assistant token (optional)

If you want an assistant that can only answer questions and cannot even create a pending request, omit `feed_request`:

```json
{ "helper_id": "agt_reader_01", "principal_type": "assistant", "device_ids": ["<DEVICE_ID>"], "actions": ["read"], "expires_at": "<UTC>" }
```

Calling `feed_request` with that token returns an MCP tool error and creates no request.
