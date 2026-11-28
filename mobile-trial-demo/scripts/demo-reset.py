#!/usr/bin/env python3
"""Reset the seeded demo trials to TRIAL_ACTIVE and restart the local demo server."""
import json, datetime, subprocess, sys, time, os

STORE = os.path.expanduser("~/.openclaw/workspace/BT_PayPal-solution/data/trial-store.json")
DEMO_IDS = ["TRL-DEMO-IOS1", "TRL-DEMO-IOS2", "TRL-DEMO-AND1", "TRL-DEMO-AND2"]

def main(ids=None):
    ids = ids or DEMO_IDS
    d = json.load(open(STORE))
    now = datetime.datetime.now(datetime.timezone.utc)
    for t in d["trials"]:
        if t["id"] in ids:
            t["status"] = "TRIAL_ACTIVE"
            for k in ("chargeOrder", "chargedAt", "returnLabel", "cancelledAt", "orderId", "captureId"):
                t.pop(k, None)
            t["createdAt"] = now.isoformat()
            t["startedAt"] = now.isoformat()
            t["trialEndsAt"] = (now + datetime.timedelta(days=30)).isoformat()
    json.dump(d, open(STORE, "w"), indent=2)
    print("reset:", ", ".join(ids))

if __name__ == "__main__":
    main(sys.argv[1:] or None)
