#!/usr/bin/env python3
"""Runner for the in-app routing self-test (P7 / #/selftest).

The checks themselves live in app.js (`window.__selfTest`) so the browser and
this runner can never disagree about what "correct" means.

    1 [荃灣] 屯門        直達
    2 [荔景] lepont      只有轉車
    3 [葵芳] 掃管笏路     只有轉車
    4 [荔景] 黃金海岸     直達

Exit codes: 0 pass · 1 fail · 2 skipped (no browser daemon in this shell)
"""
import json
import sys
import time

try:
    from browser_harness.helpers import goto_url, js, wait_for_load
except Exception:                                                # pragma: no cover
    print("SKIP: browser harness not importable")
    sys.exit(2)

BASE = "http://127.0.0.1:8732"


def main():
    try:
        goto_url(f"{BASE}/?t={int(time.time())}#/selftest")
        wait_for_load()
        time.sleep(5)
        if not js("!!window.__selfTest"):
            print("SKIP: app not reachable — start a static server on :8732 (python3 -m http.server 8732)")
            return 2
        for _ in range(40):
            time.sleep(3)
            res = js("window.__selftest ? JSON.stringify(window.__selftest) : ''")
            if res:
                break
        else:
            print("FAIL: self-test did not finish in time")
            return 1
    except Exception as e:                                       # pragma: no cover
        print(f"SKIP: browser unavailable ({e})")
        return 2

    data = json.loads(res)
    for r in data["rows"]:
        mark = "PASS" if r["ok"] else "FAIL"
        extra = "" if r["ok"] else f" — {r['why']}"
        print(f"[{mark}] #{r['id']} {r['q']}{extra}")
    print(f"\n{data['pass']}/{data['total']} passed")
    return 0 if data["pass"] == data["total"] else 1


if __name__ == "__main__":
    sys.exit(main())
