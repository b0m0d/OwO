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
test "$(adb shell id -u | tr -d '\r')" = 0

# Create an ephemeral trust/hosts overlay in the disposable emulator only.
# Keep the Android read-only partitions intact, so the emulator never reboots.
# App process and zygote must see the same mounts as init.
stage=/data/local/tmp/owo-release-qa
ca="$tls/res/raw/owo_qa_ca.pem"
subject="$(openssl x509 -in "$ca" -noout -subject_hash_old)"
adb shell "mkdir -p $stage/cacerts && cp -p /system/etc/security/cacerts/* $stage/cacerts/"
adb push "$ca" "$stage/cacerts/$subject.0"
adb shell cat /system/etc/hosts > "$RUNNER_TEMP/owo-release-hosts"
printf '\n10.0.2.2 %s\n' "$host" >> "$RUNNER_TEMP/owo-release-hosts"
adb push "$RUNNER_TEMP/owo-release-hosts" "$stage/hosts"
adb shell "chmod 0755 $stage $stage/cacerts; chmod 0644 $stage/hosts $stage/cacerts/*; chown -R 0:0 $stage; chcon -R u:object_r:system_file:s0 $stage"
adb shell "nsenter -t 1 -m -- mount -o bind $stage/cacerts /system/etc/security/cacerts"
adb shell "nsenter -t 1 -m -- mount -o bind $stage/hosts /system/etc/hosts"
# There can be a separate mount namespace for the app's zygote.
adb shell "for pid in \$(pidof zygote zygote64); do
  nsenter -t \$pid -m -- test -f /system/etc/security/cacerts/$subject.0 ||
    nsenter -t \$pid -m -- mount -o bind $stage/cacerts /system/etc/security/cacerts || exit 1
  nsenter -t \$pid -m -- grep -Fq '$host' /system/etc/hosts ||
    nsenter -t \$pid -m -- mount -o bind $stage/hosts /system/etc/hosts || exit 1
done"
adb shell "test -f /system/etc/security/cacerts/$subject.0 && grep -Fq '$host' /system/etc/hosts"
echo 'Disposable Android trust and DNS overlay ready without reboot'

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
