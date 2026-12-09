#!/usr/bin/env python3
"""Build data/restaurants.json (持牌食肆) from the FEHD restaurant-licence data on CSDI.

Source (build-time only):
  CSDI FeatureServer file API, GeoJSON of the FEHD_RL layer (same records as
  data.gov.hk's LP_Restaurants_TC.XML, but with coordinates):
  https://portal.csdi.gov.hk/csdi-webpage/file-api?dataset_id=fehd_rcd_1630036390312_58893&format=geojson&layer_name=FEHD_RL

  ~20.7 MB once, cached in scripts/.cache/ so re-runs are cheap. FEHD refreshes the
  dataset daily at 09:00; run this manually when you want a newer snapshot.

Output: [[name, addr, type, lat, lon, tags, name_en?], ...]
  type  : 普 = 普通食肆, 小 = 小食食肆, 水 = 水上食肆牌照 (FEHD NSEARCH02_TC: RL / RR / MR)
  tags  : FEHD INFO codes without '#' (A 露天座位, B/C 卡拉OK, D ISO 22000, E 生肉, F 生蠔, G 刺身, H 壽司)
  name_en is only present when it differs from the Chinese name.

Run:  python3 scripts/fetch_restaurants.py [--refresh]
"""
import gzip
import json
import pathlib
import re
import sys
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'data' / 'restaurants.json'
CACHE = ROOT / 'scripts' / '.cache' / 'restaurants.geojson'
URL = ('https://portal.csdi.gov.hk/csdi-webpage/file-api'
       '?dataset_id=fehd_rcd_1630036390312_58893&format=geojson&layer_name=FEHD_RL')
UA = {'User-Agent': 'bus-eta-build/1.0 (personal project; contact: bmokhermes@gmail.com)'}
TYPE = {'RL': '普', 'RR': '小', 'MR': '水'}


def fetch(refresh: bool) -> dict:
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    if refresh or not CACHE.exists():
        print(f'downloading {URL}', file=sys.stderr)
        req = urllib.request.Request(URL, headers=UA)
        with urllib.request.urlopen(req, timeout=180) as r:
            raw = r.read()
        CACHE.write_bytes(raw)
        print(f'  {len(raw):,} bytes -> {CACHE}', file=sys.stderr)
    return json.loads(CACHE.read_bytes())


def clean(s) -> str:
    return re.sub(r'\s+', ' ', str(s or '')).strip()


def clean_name(tc, en) -> str:
    """FEHD ships a few names that are just dashes ("-----") or "------ / 阿詩瑪";
    strip the separators, fall back to the English name when nothing is left."""
    n = re.sub(r'^[\s\-–—_/·.,]+', '', clean(tc))
    if re.search(r'沒有中文記', n):                      # FEHD placeholder for English-only licences
        n = ''
    return n or clean(en)


def tags(s: str) -> str:
    return ''.join(sorted({c[0] for c in (s or '').split('#') if c}))


def build(doc: dict) -> list[list]:
    rows, skipped = [], 0
    for f in doc.get('features', []):
        p = f.get('properties') or {}
        name = clean_name(p.get('NSEARCH03_TC'), p.get('NSEARCH03_EN'))
        try:
            lat = round(float(p['LATITUDE']), 4)
            lon = round(float(p['LONGITUDE']), 4)
        except (KeyError, TypeError, ValueError):
            skipped += 1
            continue
        if not name or not (22.1 < lat < 22.6 and 113.8 < lon < 114.5):
            skipped += 1
            continue
        code = p.get('NSEARCH02_TC') or ''
        row = [name, clean(p.get('ADDRESS_TC') or p.get('ADDRESS_EN')),
               TYPE.get(code, ''), lat, lon, tags(p.get('NSEARCH04_TC'))]
        en = clean(p.get('NSEARCH03_EN'))
        if en and en != name:
            row.append(en)
        rows.append(row)
    print(f'kept {len(rows):,} / skipped {skipped:,}', file=sys.stderr)
    return rows


def main() -> None:
    rows = build(fetch('--refresh' in sys.argv))
    if len(rows) < 15000:
        sys.exit(f'refusing to write only {len(rows)} rows — source looks wrong')
    raw = json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode()
    OUT.write_bytes(raw)
    gz = len(gzip.compress(raw, 9))
    print(f'wrote {OUT}  {len(raw):,} bytes raw / {gz:,} bytes gzip  ({len(rows):,} restaurants)')


if __name__ == '__main__':
    main()
