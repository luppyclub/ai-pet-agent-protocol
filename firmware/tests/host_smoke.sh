#!/usr/bin/env bash
# Builds the host example with ESPHome, runs it twice, and checks what the device says.
# Needs `esphome` on PATH and Node.js with `npm ci` done in the repository root.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
esphome_dir="$here/../esphome"

esphome compile "$esphome_dir/feeder-host.yaml"
program="$esphome_dir/.esphome/build/aipap-feeder-host/.pioenvs/aipap-feeder-host/program"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

run() { # log file
  # The program runs until stopped.
  ESPHOME_PREFDIR="$work/prefs" timeout 8 "$program" >"$1" 2>&1 || [ $? -eq 124 ]
  sed -i 's/\x1b\[[0-9;]*m//g' "$1"
}

expect() { # log file, count, pattern
  local found
  found="$(grep -c -E "$3" "$1" || true)"
  if [ "$found" -ne "$2" ]; then
    cat "$1"
    echo "expected $2 lines matching $3, found $found" >&2
    exit 1
  fi
}

run "$work/first.log"
expect "$work/first.log" 2 'publish reply .*cmd_feed_.*"status":"done".*"dispensed_g":20'
expect "$work/first.log" 1 'publish reply .*cmd_over_.*"reason":"portion_limit"'
grep -q -E 'publish state .*"used_g":20' "$work/first.log"
# Waits for an acknowledgement, so only the first event is sent.
expect "$work/first.log" 1 'publish event .*"type":"config.changed"'

# After a restart the dispense, the limits, and the queued events are still there.
sleep 1
run "$work/second.log"
expect "$work/second.log" 1 'publish state .*"events_pending":2.*"portion_max_g":40.*"used_g":20'

sed -n -E 's/^.*publish (description|state|event|reply) (\{.*\})$/{"topic":"\1","payload":\2}/p' \
  "$work/first.log" "$work/second.log" >"$work/messages.jsonl"
node "$here/check-messages.mjs" "$work/messages.jsonl"
echo "Host example: OK"
