#!/usr/bin/env bash
# Builds and runs the feeder logic tests on Linux. Needs g++, curl, and (for the schema
# check) Node.js with `npm ci` done in the repository root.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
source_dir="$root/firmware/esphome/components/aipap"
build="$here/build"

# The version ESPHome builds with.
version=7.4.3
sha256=ab5fbb8268b846b5f4bc5a5fee11bb2c96f7b8b846f5bef6540afb6a9cc76a5b
header="$build/include/ArduinoJson.h"

mkdir -p "$build/include"
if ! echo "$sha256  $header" | sha256sum --check --status 2>/dev/null; then
  curl -fsSL -o "$header" "https://github.com/bblanchon/ArduinoJson/releases/download/v$version/ArduinoJson-v$version.h"
  echo "$sha256  $header" | sha256sum --check --quiet
fi

"${CXX:-g++}" -std=c++17 -g -Wall -Wextra -Werror -fsanitize=address,undefined -fno-sanitize-recover=all \
  -I"$build/include" -I"$source_dir" \
  "$source_dir/core.cpp" "$source_dir/posix_tz.cpp" "$here/test_core.cpp" -o "$build/test_core"

"$build/test_core" "$root" "$build/messages.jsonl"
node "$here/check-messages.mjs" "$build/messages.jsonl"
