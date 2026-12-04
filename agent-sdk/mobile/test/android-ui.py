"""Exercise the installed APK on an isolated Android emulator."""
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

PACKAGE = os.environ.get("OWO_ANDROID_E2E_PACKAGE", "homes.dafeiyu.owo.mobile.qa")
CONTROL = "http://127.0.0.1:18794"
LOCAL_PREFLIGHT = os.environ.get("OWO_ANDROID_PREFLIGHT_LOCAL") == "1"


def adb(*args):
    result = subprocess.run(("adb", *args), capture_output=True, timeout=25)
    if result.returncode:
        raise RuntimeError("ADB failed: " + args[0])
    return result.stdout


def view(attribute, expected, prefix=False, enabled=False):
    expires = time.monotonic() + 45
    while time.monotonic() < expires:
        try:
            adb("shell", "uiautomator", "dump", "/sdcard/owo-qa.xml")
            nodes = ET.fromstring(adb("exec-out", "cat", "/sdcard/owo-qa.xml")).iter("node")
            for node in nodes:
                if enabled and node.get("enabled") != "true":
                    continue
                value = node.get(attribute, "")
                match = value.startswith(expected) if prefix else value == expected
                if attribute == "resource-id":
                    match = value.endswith("/" + expected)
                if match:
                    return node
        except (RuntimeError, ET.ParseError, subprocess.TimeoutExpired):
            pass
        time.sleep(0.7)
    raise AssertionError("Android view did not appear: " + expected)


def tap(attribute, expected, prefix=False):
    item = view(attribute, expected, prefix, enabled=True)
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", item.get("bounds", "")))
    adb("shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))


def type_into(resource, value):
    tap("resource-id", resource)
    adb("shell", "input", "text", value)


def control(path, method="GET"):
    if LOCAL_PREFLIGHT:
        with build_opener(ProxyHandler({})).open(Request(CONTROL + path, method=method), timeout=12) as reply:
            return json.load(reply)
    return json.loads(subprocess.check_output(
        ("sudo", "ip", "netns", "exec", "owo-phone-desktop", "curl",
         "--silent", "--show-error", "--fail", "--max-time", "12", "-X", method, CONTROL + path),
        timeout=15,
    ))


def desktop_link(state):
    if LOCAL_PREFLIGHT:
        control("/desktop/" + ("restore" if state == "up" else "pause"), "POST")
        return
    subprocess.run(("sudo", "ip", "-n", "owo-phone-desktop", "link", "set", "owood0", state), check=True)


def main(apk, fixture, output):
    if adb("shell", "getprop", "ro.kernel.qemu").decode().strip() != "1":
        raise RuntimeError("QA requires an isolated Android emulator")
    output.mkdir(parents=True, exist_ok=True)
    users = json.loads((fixture / "local-test-accounts.json").read_text(encoding="utf-8"))
    computer = json.loads((fixture / "desktop-ready.json").read_text(encoding="utf-8"))["computer"]
    origin = os.environ["OWO_ANDROID_QA_ORIGIN"]
    reverse = origin == "https://127.0.0.1:18790"
    is_release = PACKAGE == "homes.dafeiyu.owo.mobile"
    assert (is_release and origin == "https://owo.dafeiyu.homes") or (
        PACKAGE == "homes.dafeiyu.owo.mobile.qa" and origin in {
            "https://127.0.0.1:18790", "https://10.0.2.2:18790",
        }
    )

    def screenshot(name):
        data = adb("exec-out", "screencap", "-p")
        assert data.startswith(b"\x89PNG\r\n\x1a\n")
        (output / (name + ".png")).write_bytes(data)
        print("Captured " + name, flush=True)

    def login(email, password):
        view("text", "登录 OwO")
        type_into("email", email)
        type_into("password", password)
        tap("text", "登录")

    adb("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "1")
    if reverse:
        adb("reverse", "tcp:18790", "tcp:18790")
    try:
        connections = adb("reverse", "--list")
        assert (b"tcp:18790" in connections) == reverse, connections
        assert b"tcp:18793" not in connections
        if LOCAL_PREFLIGHT:
            assert is_release and b"tcp:443 tcp:18790" in connections
        (output / "android-reverse.txt").write_bytes(connections)
        assert b"Success" in adb("install", "-r", str(apk))
        installed_hash = None
        if is_release:
            installed_path = adb("shell", "pm", "path", PACKAGE).decode().strip()
            assert installed_path.startswith("package:") and "\n" not in installed_path
            installed = adb("exec-out", "cat", installed_path.removeprefix("package:"))
            assert installed == apk.read_bytes(), "Installed APK differs from the download"
            installed_hash = hashlib.sha256(installed).hexdigest()
        adb("shell", "am", "start", "-W", "-n", PACKAGE + "/homes.dafeiyu.owo.mobile.MainActivity")
        view("text", "登录 OwO")
        screenshot("01-login")
        login(users["primary"], users["passwordA"])
        view("content-desc", computer, prefix=True)
        screenshot("02-device")
        tap("content-desc", computer, prefix=True)
        view("text", "请在电脑上确认")
        screenshot("03-consent")
        control("/pair/allow", "POST")
        tap("text", "新任务")
        type_into("composer", "NativeAndroidQA")
        screenshot("04-composer")
        tap("resource-id", "send")
        view("text", "在电脑上待确认")
        screenshot("05-approval")
        control("/task/allow", "POST")
        view("text", "OwO QA 已完成")
        screenshot("06-result")
        counts = control("/status")
        assert counts["accepted"] == 1 and counts["decisions"] == 1 and counts["thread"] and counts["run"]

        desktop_link("down")
        view("text", "电脑暂不可达。", prefix=True)
        assert not control("/status")["online"]
        screenshot("07-offline")
        desktop_link("up")
        view("text", "已完成")
        control("/revoke", "POST")
        view("text", "设备授权已失效。重新连接后在电脑上确认。")
        screenshot("08-revoked")
        tap("content-desc", "退出登录")
        tap("text", "退出登录")
        login(users["other"], users["passwordB"])
        view("text", "还没有可用电脑")
        screenshot("09-isolated-account")
        assert control("/status")["accepted"] == 1
        counts["android_api"] = adb("shell", "getprop", "ro.build.version.sdk").decode().strip()
        counts["android"] = adb("shell", "getprop", "ro.build.version.release").decode().strip()
        counts["device"] = adb("shell", "getprop", "ro.product.model").decode().strip()
        counts["fixture"] = "HTTPS relay, desktop controller and OwOBot mobile route with a deterministic local provider"
        counts["android_transport"] = "adb reverse" if reverse else "emulator host gateway"
        if is_release:
            counts.update(package=PACKAGE, installed_apk_sha256=installed_hash, origin=origin)
        counts["desktop_transport"] = "isolated namespace 192.0.2.2/30, outbound TLS, no default route"
        if LOCAL_PREFLIGHT:
            counts["android_transport"] = "disposable emulator, test DNS and ADB reverse on HTTPS port 443"
            counts["desktop_transport"] = "Windows loopback HTTPS in a temporary fixture"
        (output / "flow.json").write_text(json.dumps(counts, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(counts))
    finally:
        desktop_link("up")
        if reverse:
            adb("reverse", "--remove", "tcp:18790")


if __name__ == "__main__":
    main(*map(Path, sys.argv[1:]))
