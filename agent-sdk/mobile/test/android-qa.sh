#!/usr/bin/env bash
set -euo pipefail
fixture="$(mktemp -d)"
evidence="${RUNNER_TEMP:?}/owo-evidence"
node --experimental-strip-types agent-sdk/mobile/test/native-fixture.mjs "$fixture" > "$evidence/service.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for attempt in $(seq 1 45); do
  if test -f "$fixture/local-test-accounts.json"; then break; fi
  if ! kill -0 "$pid" 2>/dev/null; then cat "$evidence/service.log"; exit 1; fi
  sleep 1
done
test -f "$fixture/local-test-accounts.json"
python3 agent-sdk/mobile/test/android-ui.py "$evidence/OwO-0.1.0-qa.apk" "$fixture/local-test-accounts.json" "$evidence"
