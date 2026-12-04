#!/usr/bin/env python3
"""Build compact stop/route dataset for the bus-eta PWA.

Sources (data.gov.hk open data, CORS enabled):
  KMB : https://data.etabus.gov.hk/v1/transport/kmb/{route,stop,route-stop}/
  CTB : https://rt.data.gov.hk/v2/transport/citybus/{route,route-stop,stop}
"""
import json, os, sys, time
from concurrent.futures import ThreadPoolExecutor
import urllib.request

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
os.makedirs(OUT, exist_ok=True)
UA = {"User-Agent": "hermes-bus-eta-build/1.0"}


def get(url, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=25) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception as e:
            if i == tries - 1:
                print("FAIL", url, e, file=sys.stderr)
                return None
            time.sleep(1.5 * (i + 1))


stops = {}      # (co, id) -> dict
routes = []     # list of dicts
rsmap = {}      # route key -> [stop refs]


def stop_ref(co, sid):
    """Stop table keyed by company+id; returns index into stops list."""
    k = (co, sid)
    if k not in stops:
        stops[k] = {"co": co, "id": sid, "tc": "", "en": "", "lat": None, "lon": None}
    return k


# ---------------- KMB ----------------
print("KMB stops...")
d = get("https://data.etabus.gov.hk/v1/transport/kmb/stop/")
for s in d["data"]:
    k = stop_ref("K", s["stop"])
    stops[k].update(tc=s["name_tc"], en=s["name_en"],
                    lat=float(s["lat"]), lon=float(s["long"]))

print("KMB routes...")
d = get("https://data.etabus.gov.hk/v1/transport/kmb/route/")
for r in d["data"]:
    key = f"K:{r['route']}:{r['bound']}:{r['service_type']}"
    routes.append({"key": key, "co": "K", "route": r["route"], "bound": r["bound"],
                   "st": r["service_type"], "o_tc": r["orig_tc"], "d_tc": r["dest_tc"],
                   "o_en": r["orig_en"], "d_en": r["dest_en"]})
    rsmap[key] = []

print("KMB route-stops...")
d = get("https://data.etabus.gov.hk/v1/transport/kmb/route-stop/")
for x in d["data"]:
    key = f"K:{x['route']}:{x['bound']}:{x['service_type']}"
    if key in rsmap:
        rsmap[key].append((int(x["seq"]), stop_ref("K", x["stop"])))

# ---------------- Citybus ----------------
print("CTB routes...")
d = get("https://rt.data.gov.hk/v2/transport/citybus/route/CTB")
ctb = d["data"]
print(f"  {len(ctb)} CTB routes")


def fetch_rs(route):
    out = {}
    for dr, bound in (("outbound", "O"), ("inbound", "I")):
        j = get(f"https://rt.data.gov.hk/v2/transport/citybus/route-stop/CTB/{route}/{dr}")
        if j and j.get("data"):
            out[bound] = [(int(v["seq"]), v["stop"]) for v in j["data"]]
    return route, out


with ThreadPoolExecutor(max_workers=10) as ex:
    results = list(ex.map(fetch_rs, [r["route"] for r in ctb]))
print("  route-stops fetched")

for (route, dirs), meta in zip(results, ctb):
    for bound, seqs in dirs.items():
        key = f"C:{route}:{bound}"
        routes.append({"key": key, "co": "C", "route": route, "bound": bound, "st": "",
                       "o_tc": meta["orig_tc"], "d_tc": meta["dest_tc"],
                       "o_en": meta["orig_en"], "d_en": meta["dest_en"]})
        rsmap[key] = [(seq, stop_ref("C", sid)) for seq, sid in seqs]

print("CTB stop names...")
ctb_ids = sorted({k[1] for k in stops if k[0] == "C"})
print(f"  {len(ctb_ids)} unique CTB stops")


def fetch_stop(sid):
    j = get(f"https://rt.data.gov.hk/v2/transport/citybus/stop/{sid}")
    return sid, (j or {}).get("data") or {}


with ThreadPoolExecutor(max_workers=10) as ex:
    for sid, s in ex.map(fetch_stop, ctb_ids):
        if s:
            k = ("C", sid)
            stops[k].update(tc=s.get("name_tc", ""), en=s.get("name_en", ""),
                            lat=float(s.get("lat") or 0), lon=float(s.get("long") or 0))

# ---------------- assemble ----------------
slist, sidx = [], {}
for k, s in stops.items():
    if not s["tc"] and not s["en"]:
        continue
    sidx[k] = len(slist)
    slist.append([s["co"], s["id"], s["tc"], s["en"],
                  round(s["lat"], 5) if s["lat"] else 0,
                  round(s["lon"], 5) if s["lon"] else 0])

rout = []
for r in routes:
    seqs = sorted(rsmap.get(r["key"], []))
    idx = [sidx[k] for _, k in seqs if k in sidx]
    if len(idx) < 2:
        continue
    rout.append({"k": r["key"], "co": r["co"], "r": r["route"], "b": r["bound"],
                 "s": r["st"], "o": r["o_tc"], "d": r["d_tc"],
                 "oe": r["o_en"], "de": r["d_en"], "p": idx})

out = {"v": time.strftime("%Y%m%d%H%M"), "stops": slist, "routes": rout}
path = os.path.join(OUT, "index.json")
with open(path, "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, separators=(",", ":"))

print(f"wrote {path}: {len(slist)} stops, {len(rout)} routes, "
      f"{os.path.getsize(path)/1e6:.2f} MB")
