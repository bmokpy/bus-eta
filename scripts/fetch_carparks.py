#!/usr/bin/env python3
"""Build data/carparks.json (泊車) from the one-stop parking vacancy API.

Source (build-time only, no key, CORS *):
  https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&lang=zh_TW
  (Digital Policy Office "停車場空置車位資訊（整合版）", merges TD + EKEO data)
  ~382 KB JSON each run, no cache needed. Real-time vacancy is NOT snapshotted —
  the app fetches `data=vacancy` live (97 KB raw / 6 KB gzip).

Output: [[id, name, addr, lat, lon, height, price, fac, spaces, fee], ...]
  id     : park_Id — the key the live vacancy feed joins on
  addr   : displayAddress (zh_TW)
  height : lowest height limit in metres (null = not published; the feed often ships
           height 0 with the tariff stuffed into `remark` instead)
  price  : private-car hourly charge in HK$ (only ~24 of 590 parks publish one)
  fac    : facility letters, e=EV充電 d=傷健位 u=上落貨 w=洗車 v=代客泊車
  spaces : total private-car spaces (only ~25 parks publish one)
  fee    : operator free-text tariff, tag-stripped, only when it actually holds
           prices (otherwise ''). Never parsed into numbers — too irregular.

Run:  python3 scripts/fetch_carparks.py
"""
import gzip
import json
import pathlib
import re
import sys
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'data' / 'carparks.json'
URL = 'https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&lang=zh_TW'
UA = {'User-Agent': 'bus-eta-build/1.0 (personal project; contact: bmokhermes@gmail.com)'}
FAC = {'evCharger': 'e', 'disabilities': 'd', 'unloading': 'u', 'washing': 'w', 'valet-parking': 'v'}


def clean(s) -> str:
    return re.sub(r'\s+', ' ', str(s or '')).strip()


def strip_tags(s) -> str:
    s = re.sub(r'<[^>]+>', ' ', str(s or ''))
    for a, b in (('&nbsp;', ' '), ('&amp;', '&'), ('&lt;', '<'), ('&gt;', '>'), ('&quot;', '"')):
        s = s.replace(a, b)
    return clean(s)


FEE_HEAD = re.compile(r'^\s*(?:高度限制\s*[:：]?\s*[\d.]+\s*(?:米|m)\s*[*·,\s]*)+', re.I)


def fee_text(r: dict) -> str:
    """Operators with no structured tariff dump it into heightLimits[].remark
    (with height 0). Keep it only when it actually holds a price."""
    for h in (r.get('heightLimits') or []):
        rem = strip_tags((h or {}).get('remark'))
        rem = re.sub(r'^高度限制\s*[:：]\s*', '', rem)
        rem = FEE_HEAD.sub('', rem).replace('*', '').strip(' ·,;')
        if '$' in rem:
            return rem[:140]
    return ''


def num(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f else None            # NaN guard


def hourly(pc: dict):
    """Private-car hourly rate: prefer type == 'hourly', else the first entry."""
    charges = (pc or {}).get('hourlyCharges') or []
    for c in charges:
        if (c or {}).get('type') == 'hourly' and num(c.get('price')) is not None:
            return num(c['price'])
    for c in charges:
        if num((c or {}).get('price')) is not None:
            return num(c['price'])
    return None


def build(results: list) -> list[list]:
    rows, skipped = [], 0
    for r in results:
        if not isinstance(r, dict):
            skipped += 1
            continue
        pid, name = clean(r.get('park_Id')), clean(r.get('name'))
        lat, lon = num(r.get('latitude')), num(r.get('longitude'))
        if not pid or not name or lat is None or lon is None:
            skipped += 1
            continue
        if not (22.1 < lat < 22.6 and 113.8 < lon < 114.5):
            skipped += 1
            continue
        hs = [num(h.get('height')) for h in (r.get('heightLimits') or []) if isinstance(h, dict)]
        hs = [h for h in hs if h]
        pc = r.get('privateCar') if isinstance(r.get('privateCar'), dict) else {}
        rows.append([
            pid, name, clean(r.get('displayAddress')), round(lat, 5), round(lon, 5),
            min(hs) if hs else None,
            hourly(pc),
            ''.join(sorted({FAC[f] for f in (r.get('facilities') or []) if f in FAC})),
            num(pc.get('space')),
            fee_text(r),
        ])
    print(f'kept {len(rows):,} / skipped {skipped:,}', file=sys.stderr)
    return rows


def main() -> None:
    req = urllib.request.Request(URL, headers=UA)
    with urllib.request.urlopen(req, timeout=120) as r:
        doc = json.loads(r.read())
    rows = build(doc.get('results') or [])
    if len(rows) < 400:
        sys.exit(f'refusing to write only {len(rows)} rows — source looks wrong')
    raw = json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode()
    OUT.write_bytes(raw)
    gz = len(gzip.compress(raw, 9))
    withvac = sum(1 for r in rows if r[8] is not None)
    print(f'wrote {OUT}  {len(raw):,} bytes raw / {gz:,} bytes gzip  '
          f'({len(rows):,} car parks, {withvac:,} with a published space count)')


if __name__ == '__main__':
    main()
