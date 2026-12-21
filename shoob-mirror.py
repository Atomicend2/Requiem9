#!/usr/bin/env python3
"""
Shoob card mirror downloader — run this on a PC/phone connected to your HOME
WiFi (Shoob blocks server IPs but allows home networks).
Python 3 needed. Usage:
  pip install requests
  python shoob-mirror.py
It resumes where it left off, so you can stop and rerun any time.
~36,000 images, about 2-3 GB total.
"""
import os, sys, time, json
import requests

VM = "https://requiemorder.qd.je/api/v1"
KEY = "MK-149a2e008aea8e5ae6da6afd0ea9ae06"
CACHE = "mirror-progress.json"
WORKERS = 4

s = requests.Session()
s.headers.update({"x-mirror-key": KEY, "User-Agent": "Mozilla/5.0"})

def load_progress():
    try:
        with open(CACHE) as f: return set(json.load(f))
    except Exception: return set()

def save_progress(done):
    with open(CACHE, "w") as f: json.dump(sorted(done), f)

def main():
    print("Fetching manifest from VM...")
    r = s.get(VM + "/cardimg/manifest", timeout=60)
    items = r.json()["items"]
    done = load_progress()
    todo = [it for it in items if it["id"] not in done]
    print(f"Total {len(items)}, already mirrored {len(done)}, remaining {len(todo)}")
    ok, fail = 0, 0
    t0 = time.time()
    for i, it in enumerate(todo):
        try:
            img = s.get(it["url"], timeout=30)
            ext = "gif" if it.get("animated") else "webp"
            ctype = img.headers.get("content-type", "")
            if img.status_code == 200 and "image" in ctype:
                up = s.post(VM + "/cardimg?id=" + it["id"] + "&ext=" + ext,
                            data=img.content, timeout=60)
                if up.ok:
                    ok += 1
                else:
                    fail += 1
                    print("upload failed", it["id"], up.status_code)
            else:
                fail += 1
        except Exception as e:
            fail += 1
            print("err", it["id"], str(e)[:80])
        done.add(it["id"])
        if (i + 1) % 25 == 0:
            save_progress(done)
            rate = (i + 1) / max(time.time() - t0, 1)
            print(f"{i+1}/{len(todo)}  ok={ok} fail={fail}  {rate:.1f}/s  "
                  f"eta={(len(todo)-i-1)/max(rate,0.01)/3600:.1f}h")
    save_progress(done)
    st = s.get(VM + "/cardimg/status", timeout=30).json()
    print("DONE. Mirrored on VM:", st.get("mirrored"))

if __name__ == "__main__":
    main()
