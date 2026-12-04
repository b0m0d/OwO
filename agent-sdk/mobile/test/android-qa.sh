#!/usr/bin/env bash
set -euo pipefail
fixture="$(mktemp -d)"
evidence="${RUNNER_TEMP:?}/owo-evidence"
tls="$RUNNER_TEMP/owo-qa-tls"
desktop=owo-phone-desktop
account_pid=""
cleanup() {
  if [ -n "$account_pid" ]; then kill "$account_pid" 2>/dev/null || true; fi
  pids="$(sudo ip netns pids "$desktop" 2>/dev/null)" || true
  if [ -n "$pids" ]; then sudo kill $pids 2>/dev/null || true; fi
  sudo ip netns del "$desktop" 2>/dev/null || true
}
trap cleanup EXIT
sudo ip netns add "$desktop"
sudo ip link add owoodgw type veth peer name owood0 netns "$desktop"
sudo ip addr add 192.0.2.1/30 dev owoodgw
sudo ip link set owoodgw up
sudo ip -n "$desktop" addr add 192.0.2.2/30 dev owood0
sudo ip -n "$desktop" link set owood0 up
sudo ip -n "$desktop" link set lo up
node agent-sdk/mobile/test/relay-qa-accounts.mjs "$fixture" "$tls" > "$evidence/relay.log" 2>&1 &
account_pid=$!
for attempt in $(seq 1 40); do
  if test -f "$fixture/local-test-accounts.json"; then break; fi
  if ! kill -0 "$account_pid" 2>/dev/null; then cat "$evidence/relay.log"; exit 1; fi
  sleep 1
done
test -f "$fixture/local-test-accounts.json"
sudo ip netns exec "$desktop" curl --silent --show-error --fail --max-time 5 \
  --cacert "$tls/res/raw/owo_qa_ca.pem" https://192.0.2.1:18790/account/api/health
sudo ip netns exec "$desktop" runuser -u "$(id -un)" -- env NODE_EXTRA_CA_CERTS="$tls/res/raw/owo_qa_ca.pem" \
  "$(command -v node)" --experimental-strip-types agent-sdk/mobile/test/native-fixture.mjs "$fixture" > "$evidence/desktop.log" 2>&1 &
desktop_pid=$!
for attempt in $(seq 1 40); do
  if test -f "$fixture/desktop-ready.json"; then break; fi
  if ! kill -0 "$desktop_pid" 2>/dev/null; then cat "$evidence/desktop.log"; exit 1; fi
  sleep 1
done
test -f "$fixture/desktop-ready.json"
{
  printf 'Android transport %s\n' "${OWO_ANDROID_QA_ORIGIN:?}"
  sudo ip -n "$desktop" addr show
  sudo ip -n "$desktop" route show
  sudo ip netns exec "$desktop" ss -lnt
  adb shell ip route
} > "$evidence/network.txt"
apk="$evidence/OwO-0.1.1-qa.apk"
if [ -n "${OWO_ANDROID_RELEASE_APK:-}" ]; then
  apk="$fixture/downloaded.apk"
  curl --noproxy '*' --fail --silent --show-error --max-time 12 --resolve owo.dafeiyu.homes:443:127.0.0.1 \
    --cacert "$tls/res/raw/owo_qa_ca.pem" -D "$evidence/download-headers.txt" \
    https://owo.dafeiyu.homes/downloads/OwO-0.1.1.apk -o "$apk"
  cmp "$OWO_ANDROID_RELEASE_APK" "$apk"
  sha256sum "$apk" | awk '{print $1}' > "$evidence/download-sha256.txt"
fi
python3 agent-sdk/mobile/test/android-ui.py "$apk" "$fixture" "$evidence"
grep -E '^desktop 192\.0\.2\.2 -> 192\.0\.2\.1 TLSv1\.[23]$' "$evidence/relay.log"
grep -E '^android 127\.0\.0\.1 -> 127\.0\.0\.1 TLSv1\.[23]$' "$evidence/relay.log"
if [ -n "${OWO_ANDROID_RELEASE_APK:-}" ]; then
  grep -Fx 'Android release SNI owo.dafeiyu.homes' "$evidence/relay.log"
fi
