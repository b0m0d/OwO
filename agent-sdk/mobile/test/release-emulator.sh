#!/usr/bin/env bash
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_ACTIONS:?}"
test "$GITHUB_ACTIONS" = true
apk="${1:?Pass the verified release APK}"
evidence="$RUNNER_TEMP/owo-evidence"
tls="$RUNNER_TEMP/owo-qa-tls"
host=owo.dafeiyu.homes
test "$(adb shell getprop ro.kernel.qemu | tr -d '\r')" = 1
test "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" = 30
case "$(adb shell getprop ro.build.type | tr -d '\r')" in
  userdebug|eng) ;;
  *) echo 'Use a disposable Android 30 debug system image'; exit 1 ;;
esac

adb root
timeout 60 adb wait-for-device
# ADB can lose its transport as remount -R triggers the debug emulator reboot.
# Check the actual reboot and require a successful remount before using test TLS.
before_boot="$(adb shell cat /proc/sys/kernel/random/boot_id | tr -d '\r')"
adb remount -R || echo 'ADB transport closed during remount/reboot; verifying outcome'
rebooted=0
for attempt in $(seq 1 75); do
  current="$(adb shell cat /proc/sys/kernel/random/boot_id 2>/dev/null | tr -d '\r' || true)"
  ready="$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)"
  if [ -n "$current" ] && [ "$current" != "$before_boot" ] && [ "$ready" = 1 ]; then
    rebooted=1
    break
  fi
  sleep 2
done
test "$rebooted" = 1
adb root
timeout 60 adb wait-for-device
test "$(adb shell id -u | tr -d '\r')" = 0
adb remount

ca="$tls/res/raw/owo_qa_ca.pem"
subject="$(openssl x509 -in "$ca" -noout -subject_hash_old)"
trusted="/system/etc/security/cacerts/$subject.0"
adb push "$ca" "$trusted"
adb shell chmod 0644 "$trusted"
adb shell restorecon "$trusted"
adb shell cat /system/etc/hosts > "$RUNNER_TEMP/owo-release-hosts"
printf '\n10.0.2.2 %s\n' "$host" >> "$RUNNER_TEMP/owo-release-hosts"
adb push "$RUNNER_TEMP/owo-release-hosts" /system/etc/hosts
adb shell chmod 0644 /system/etc/hosts
adb shell restorecon /system/etc/hosts

# Scope all HTTPS in this disposable emulator to the fixture's host alias.
adb shell 'iptables -I OUTPUT 1 -p tcp --dport 443 ! -d 10.0.2.2 -j REJECT'
adb shell 'ip6tables -I OUTPUT 1 -p tcp --dport 443 -j REJECT'
adb shell "ping -c 1 -W 1 $host" > "$evidence/isolated-name-resolution.txt" 2>&1 || true
grep -F "$host (10.0.2.2)" "$evidence/isolated-name-resolution.txt"
adb shell 'iptables -S OUTPUT' > "$evidence/isolated-https-egress.txt"
adb shell 'ip6tables -S OUTPUT' >> "$evidence/isolated-https-egress.txt"

redirect=(-t nat -d 127.0.0.1/32 -p tcp --dport 443 -j REDIRECT --to-ports 18790)
sudo iptables "${redirect[@]:0:2}" -A OUTPUT "${redirect[@]:2}"
cleanup() {
  sudo iptables "${redirect[@]:0:2}" -D OUTPUT "${redirect[@]:2}"
}
trap cleanup EXIT
OWO_ANDROID_QA_ORIGIN="https://$host" OWO_ANDROID_E2E_PACKAGE=homes.dafeiyu.owo.mobile \
  OWO_ANDROID_RELEASE_APK="$apk" bash agent-sdk/mobile/test/android-qa.sh
