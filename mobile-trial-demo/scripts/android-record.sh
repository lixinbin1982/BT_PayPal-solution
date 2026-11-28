#!/bin/bash
# Record an Android demo clip: charge or cancel the seeded trial.
# usage: android-record.sh charge|cancel <outfile>
set -e
MODE=${1:-charge}
OUT=${2:-/tmp/android-$MODE.mp4}
ADB=~/Library/Android/sdk/platform-tools/adb
BASE=http://10.0.2.2:3100
if [ "$MODE" = "charge" ]; then BUYER=android-demo; NEEDLE='SIMULATE DAY 30'; DONE='CHARGED';
else BUYER=android-demo-cancel; NEEDLE='CANCEL TRIAL'; DONE='CANCELLED'; fi

dump_ui() { # $1 = local out path
  $ADB shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 || true
  $ADB exec-out cat /sdcard/ui.xml > "$1"
}

find_tap() { # $1 = xml, $2 = needle -> "x y"
  python3 - "$1" "$2" <<'PY'
import re,sys,xml.etree.ElementTree as ET
xml, needle = sys.argv[1], sys.argv[2].upper()
root = ET.parse(xml).getroot()
for n in root.iter('node'):
    if needle in (n.get('text') or '').upper() and n.get('bounds'):
        x1,y1,x2,y2 = map(int, re.findall(r'\d+', n.get('bounds')))
        print((x1+x2)//2, (y1+y2)//2); break
PY
}

$ADB shell am force-stop com.benli.trialvault || true
$ADB shell rm -f /sdcard/demo.mp4 || true
$ADB shell screenrecord --bit-rate 8000000 --time-limit 45 /sdcard/demo.mp4 &
REC=$!
sleep 2
$ADB shell am start -n com.benli.trialvault/.MainActivity --es base_url "$BASE" --es buyer_id "$BUYER" >/dev/null
sleep 7
dump_ui /tmp/ui.xml
COORDS=$(find_tap /tmp/ui.xml "$NEEDLE")
if [ -z "$COORDS" ]; then echo "button '$NEEDLE' not found"; exit 1; fi
echo "tap at $COORDS"
$ADB shell input tap $COORDS
sleep 14
dump_ui /tmp/ui2.xml
if grep -q "$DONE" /tmp/ui2.xml; then echo "reached $DONE"; else echo "WARN: $DONE not seen"; fi
wait $REC 2>/dev/null || true
$ADB pull /sdcard/demo.mp4 "$OUT" >/dev/null
ls -l "$OUT"
