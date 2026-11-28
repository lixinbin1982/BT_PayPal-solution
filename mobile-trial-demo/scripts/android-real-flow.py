#!/usr/bin/env python3
"""Drive the Android trial flow including the PayPal Chrome Custom Tab login."""
import re, subprocess, sys, time, xml.etree.ElementTree as ET

ADB = subprocess.run(["bash", "-lc", "echo ~/Library/Android/sdk/platform-tools/adb"], capture_output=True, text=True).stdout.strip()
PKG = "com.benli.trialvault"
BASE = "http://10.0.2.2:3100"


def sh(*args, timeout=60):
    return subprocess.run([ADB, *args], capture_output=True, text=True, timeout=timeout).stdout


def dump():
    sh("shell", "uiautomator", "dump", "/sdcard/ui.xml")
    xml = sh("exec-out", "cat", "/sdcard/ui.xml")
    try:
        return ET.fromstring(xml)
    except ET.ParseError:
        return None


def nodes(root):
    if root is None:
        return []
    out = []
    for n in root.iter("node"):
        t = (n.get("text") or "").strip()
        d = (n.get("content-desc") or "").strip()
        b = n.get("bounds")
        if (t or d) and b:
            x1, y1, x2, y2 = map(int, re.findall(r"\d+", b))
            out.append({"text": t or d, "cls": n.get("class"), "cx": (x1 + x2) // 2, "cy": (y1 + y2) // 2})
    return out


def find(root, *needles, cls=None):
    for n in nodes(root):
        if cls and cls not in (n["cls"] or ""):
            continue
        low = n["text"].lower()
        for needle in needles:
            if needle.lower() in low:
                return n
    return None


def tap(n):
    sh("shell", "input", "tap", str(n["cx"]), str(n["cy"]))
    time.sleep(1.2)


def focus():
    out = sh("shell", "dumpsys", "window")
    m = re.search(r"mCurrentFocus=.*?([A-Za-z0-9_.]+/[A-Za-z0-9_.$]+)", out)
    return m.group(1) if m else ""


def type_text(s):
    # adb input text: spaces must be %s; keep it URL-safe
    sh("shell", "input", "text", s.replace(" ", "%s"))
    time.sleep(1)


def main(email, password, buyer):
    print("== clearing Chrome to force a fresh PayPal login")
    sh("shell", "pm", "clear", "com.android.chrome")
    sh("shell", "am", "force-stop", PKG)
    sh("shell", "am", "start", "-n", f"{PKG}/.MainActivity", "--es", "base_url", BASE, "--es", "buyer_id", buyer)
    time.sleep(6)

    root = dump()
    start = find(root, "START 30-DAY TRIAL", "SIMULATE DAY 30")
    if not start:
        print("!! start button not found"); return 1
    tap(start)
    print("== tapped start, waiting for PayPal")

    deadline = time.time() + 180
    typed_email = typed_pwd = False
    while time.time() < deadline:
        f = focus()
        if PKG in f and not typed_pwd:
            time.sleep(1)
            continue
        root = dump()
        if root is None:
            time.sleep(1)
            continue

        # Chrome first-run / cookie banners
        for label in ["Use without an account", "不使用帐户", "仅使用", "No thanks", "不用了",
                      "Yes, I accept", "接受", "Got it", "知道了", "Close", "关闭"]:
            n = find(root, label)
            if n:
                tap(n); print(f"== dismissed '{label}'"); time.sleep(1.5)
                break
        else:
            pass

        agree = find(root, "Agree and Continue", "同意并继续", "Agree")
        if agree and typed_pwd:
            tap(agree); print("== tapped agree"); break

        if not typed_email:
            field = find(root, "Email or mobile number", "电子邮箱地址或手机号码", "邮箱")
            if field:
                tap(field); type_text(email); typed_email = True
                print("== typed email")
                nxt = find(root, "Next", "下一页", "下一步")
                if nxt: tap(nxt); print("== tapped next")
                time.sleep(2); continue

        if typed_email and not typed_pwd:
            pwd = find(root, "Password", "密码")
            if pwd:
                tap(pwd); type_text(password); typed_pwd = True
                print("== typed password")
                login = find(root, "Log In", "登录")
                if login: tap(login); print("== tapped login")
                time.sleep(3); continue
        time.sleep(1.5)

    # back to the app: wait for TRIAL ACTIVE
    deadline = time.time() + 120
    while time.time() < deadline:
        root = dump()
        if find(root, "TRIAL ACTIVE"):
            print("== TRIAL ACTIVE"); break
        time.sleep(2)
    else:
        print("!! trial not active"); return 2

    time.sleep(2)
    root = dump()
    charge = find(root, "SIMULATE DAY 30")
    if not charge:
        print("!! charge button missing"); return 3
    tap(charge)
    print("== charging…")

    deadline = time.time() + 120
    while time.time() < deadline:
        root = dump()
        if find(root, "CHARGED"):
            print("== CHARGED")
            return 0
        time.sleep(2)
    print("!! not charged"); return 4


if __name__ == "__main__":
    email = sys.argv[1]
    password = sys.argv[2]
    buyer = sys.argv[3] if len(sys.argv) > 3 else "real-android-run"
    sys.exit(main(email, password, buyer))
