#!/usr/bin/env python3
"""Sample which KMB routes are actually running, hour by hour.

KMB publishes no timetable feed, so the only way to tell a normal all-day route
from a peak-only one (61P, 252S, ...) is to watch real ETAs over several days.

Output: data/service-samples/<YYYY-MM-DD>/<HH>.json
    {"ts": "...", "running": {"58M": {"s": "1", "dirs": ["O"], "soon": 3}}, ...}

Usage:
    python3 scripts/sample_service.py            # all routes, polite pacing
    python3 scripts/sample_service.py --limit 5  # quick check
"""
import argparse
import json
import pathlib
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

HK = timezone(timedelta(hours=8))
ROOT = pathlib.Path(__file__).resolve().parent.parent
API = 'https://data.etabus.gov.hk/v1/transport/kmb/route-eta/{route}/{st}'
UA = 'hermes-bus-eta/1.0 (https://github.com/bmokpy/bus-eta)'


def routes_to_sample():
    db = json.loads((ROOT / 'data/index.json').read_text())
    seen = {}
    for r in db['routes']:
        if r['co'] != 'K':
            continue
        st = str(r.get('s') or '1')
        key = (r['r'], st)
        if key not in seen:
            seen[key] = {'route': r['r'], 'st': st, 'dirs': set()}
        seen[key]['dirs'].add(r['b'])
    out = list(seen.values())
    for o in out:
        o['dirs'] = sorted(o['dirs'])
    return out


def sample(route, st, timeout=12):
    url = API.format(route=urllib.parse.quote(route), st=urllib.parse.quote(st))
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.load(resp)
    now = datetime.now(timezone.utc)
    soon = 0
    dirs = set()
    for e in data.get('data') or []:
        eta = e.get('eta')
        if not eta:
            continue
        try:
            when = datetime.fromisoformat(eta)
        except ValueError:
            continue
        if when - now <= timedelta(hours=1):
            soon += 1
            dirs.add(e.get('dir'))
    return soon, sorted(d for d in dirs if d)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--sleep', type=float, default=0.45)
    ap.add_argument('--shard', type=str, default='', help='i/n — sample only every nth slice')
    args = ap.parse_args()

    rows = routes_to_sample()
    if args.shard:
        i, n = args.shard.split('/')
        rows = [r for k, r in enumerate(rows) if k % int(n) == int(i)]
    if args.limit:
        rows = rows[:args.limit]

    now = datetime.now(HK)
    outdir = ROOT / 'data/service-samples' / now.strftime('%Y-%m-%d')
    outdir.mkdir(parents=True, exist_ok=True)

    running, failed = {}, 0
    for i, r in enumerate(rows, 1):
        try:
            soon, dirs = sample(r['route'], r['st'])
        except Exception:
            failed += 1
            soon, dirs = 0, []
        if soon:
            running[r['route']] = {'s': r['st'], 'dirs': dirs, 'soon': soon}
        if i % 50 == 0:
            print(f'  {i}/{len(rows)} … {len(running)} running', flush=True)
        time.sleep(args.sleep)

    out = {'ts': now.isoformat(timespec='seconds'), 'shard': args.shard,
           'sampled': len(rows),
           'failed': failed, 'running': running}
    name = f'{now:%H}' + ('' if not args.shard else '-s' + args.shard.split('/')[0]) + '.json'
    (outdir / name).write_text(json.dumps(out, ensure_ascii=False, indent=1))
    print(f'{now:%Y-%m-%d %H:%M} HKT · sampled {len(rows)} · running {len(running)} · failed {failed}')
    print(outdir / name)


if __name__ == '__main__':
    main()
