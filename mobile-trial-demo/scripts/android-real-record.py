#!/usr/bin/env python3
"""Record the full Android trial flow (Chrome Custom Tab PayPal login included).

usage: android-real-record.py <email> <password> <buyerId> <outfile>
"""
import re, subprocess, sys, time, xml.etree.ElementTree as ET

ADB = subprocess.run(["bash", "-lc", "echo ~/Library/Android/sdk/platform-tools/adb"], capture_output=True, text=True).stdout.strip()
PKG = "com.benli.trialvault"
BASE = "http://10.0.2.2:3100"


def sh(*args, timeout=60):
    return subprocess.run([ADB, *args], capture_output=True, text=True, timeout=timeout).stdout


def dump():
    for _ in range(3):
        sh("shell", "uiautomator", "dump", "/sdcard/ui.xml")
        xml = sh("exec-out", "cat", "/sdcard/ui.xml")
        try:
            return ET.fromstring(xml)
        except ET.ParseError:
            time.sleep(0.6)
    return None


def nodes(root):
    out = []
    if root is None:
        return out
    for n in root.iter("node"):
        t = (n.get("text") or "").strip() or (n.get("content-desc") or "").strip()
        b = n.get("bounds")
        if t and b:
            x1, y1, x2, y2 = map(int, re.findall(r"\d+", b))
            out.append({"t": t, "cx": (x1 + x2) // 2, "cy": (y1 + y2) // 2, "y1": y1, "y2": y2})
    return out


def find(root, *needles, exact=False):
    for n in nodes(root):
        low = n["t"].lower()
        for needle in needles:
            if (low == needle.lower()) if exact else (needle.lower() in low):
                return n
    return None


def tap(n, pause=1.2):
    sh("shell", "input", "tap", str(n["cx"]), str(n["cy"]))
    time.sleep(pause)


def type_text(s):
    sh("shell", "input", "text", s.replace(" ", "%s"))
    time.sleep(1)


def focus():
    out = sh("shell", "dumpsys", "window")
    m = re.search(r"mCurrentFocus=.*?([A-Za-z0-9_.]+/[A-Za-z0-9_.$]+)", out)
    return m.group(1) if m else ""


def wait_for(texts, timeout, exact=False):
    deadline = time.time() + timeout
    while time.time() < deadline:
        root = dump()
        n = find(root, *texts, exact=exact)
        if n:
            return n
        time.sleep(1.2)
    return None


def main(email, password, buyer, out):
    print("resetting app (Chrome kept past first-run)", flush=True)
    sh("shell", "am", "force-stop", "com.android.chrome")
    sh("shell", "am", "force-stop", PKG)
    sh("shell", "rm", "-f", "/sdcard/demo.mp4")

    print("start recording", flush=True)
    rec = subprocess.Popen([ADB, "shell", "screenrecord", "--bit-rate", "8000000",
                            "--time-limit", "200", "/sdcard/demo.mp4"])
    time.sleep(2)

    sh("shell", "am", "start", "-n", f"{PKG}/.MainActivity", "--es", "base_url", BASE, "--es", "buyer_id", buyer)
    time.sleep(7)

    start = wait_for(["START 30-DAY TRIAL"], 30)
    if not start:
        print("!! start missing", flush=True); return 1
    tap(start)
    print("tapped start", flush=True)

    # Chrome onboarding can appear on a fresh profile
    for _ in range(4):
        root = dump()
        onb = find(root, "Use without an account", "不使用帐户", "Accept", "接受", "Got it", "知道了")
        if onb:
            tap(onb, 2)
        else:
            break

    email_node = wait_for(["Email or mobile number", "电子邮箱地址或手机号码", "Email or mobile"], 60)
    if not email_node:
        print("!! paypal email field missing", flush=True); return 2
    tap(email_node)
    type_text(email)
    print("typed email", flush=True)

    nxt = wait_for(["Next", "下一页"], 20)
    if nxt: tap(nxt, 2)

    pwd = wait_for(["Password", "密码"], 40, exact=True)
    if not pwd:
        print("!! password field missing", flush=True); return 3
    tap(pwd)
    type_text(password)
    print("typed password", flush=True)

    login = wait_for(["Log In", "登录"], 20)
    if login: tap(login, 2)
    sh("shell", "input", "keyevent", "66")   # submit as well
    time.sleep(5)

    # dismiss "Save password?" sheet by tapping the page area
    time.sleep(2)
    # dismiss Google "Save password?" sheet if it is covering the page
    root = dump()
    if find(root, "Save password?", "保存密码"):
        sh("shell", "input", "tap", "540", "900")
        time.sleep(2)
    agree = wait_for(["Agree and Continue", "同意并继续"], 90)
    if not agree:
        sh("shell", "input", "swipe", "540", "1900", "540", "1100", "300")
        time.sleep(2)
        agree = wait_for(["Agree and Continue", "同意并继续"], 20)
    if not agree:
        root = dump()
        print("!! agree missing; page has:", [n["t"] for n in nodes(root)][:12], flush=True)
        return 4
    tap(agree, 2)
    print("tapped agree", flush=True)

    active = wait_for(["TRIAL ACTIVE"], 120)
    if not active:
        print("!! trial not active", flush=True); return 5
    print("TRIAL ACTIVE", flush=True)
    time.sleep(3)

    charge = wait_for(["SIMULATE DAY 30"], 30)
    if not charge:
        print("!! charge button missing", flush=True); return 6
    tap(charge)
    print("charging", flush=True)

    charged = wait_for(["CHARGED"], 150)
    if not charged:
        print("!! not charged", flush=True); return 7
    print("CHARGED", flush=True)
    time.sleep(9)                      # hold the result screen on camera

    sh("shell", "pkill", "-INT", "screenrecord")
    try:
        rec.wait(timeout=25)
    except Exception:
        pass
    time.sleep(3)
    sh("pull", "/sdcard/demo.mp4", out)
    print("saved", out, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]))
