#!/usr/bin/env python3
"""Build data/toilets.json from FEHD open data + MTR station toilets.

Sources (build-time only; FEHD has no CORS):
  FEHD : https://www.fehd.gov.hk/tc_chi/map/fehd_map_c.xml   (806 public toilets)
  MTR  : https://www.mtr.com.hk/en/customer/services/nearbytoilet.html  (station toilets)
  GEO  : https://nominatim.openstreetmap.org/search          (MTR station coordinates)

Output: [[name, addr, lat, lon, hours, kind], ...]  kind = "FEHD" | "MTR"

Run manually when you want fresh data:  python3 scripts/fetch_toilets.py
"""
import html
import json
import pathlib
import re
import sys
import time
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'data' / 'toilets.json'
CACHE = ROOT / 'scripts' / '.cache' / 'nominatim.json'
UA = {'User-Agent': 'bus-eta-build/1.0 (personal project; contact: bmokhermes@gmail.com)'}

FEHD_URL = 'https://www.fehd.gov.hk/tc_chi/map/fehd_map_c.xml'
MTR_URL = 'https://www.mtr.com.hk/en/customer/services/nearbytoilet.html'


def get(url: str) -> bytes:
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60).read()


def tag(block: str, name: str) -> str:
    m = re.search(rf'<{name}>(.*?)</{name}>', block, re.S)
    return re.sub(r'\s+', ' ', html.unescape(m.group(1) if m else '')).strip()


def fehd() -> list[list]:
    xml = get(FEHD_URL).decode('utf-8', 'replace')
    rows, seen = [], set()
    for b in re.findall(r'<map>(.*?)</map>', xml, re.S):
        if '<map_type>toilet</map_type>' not in b:
            continue
        lat, lon = [float(x) for x in tag(b, 'map_coordinate').split(',')]
        key = (round(lat, 6), round(lon, 6))
        if key in seen:
            continue
        seen.add(key)
        # 中文版 XML 用 _c 後綴（fehd_map_c.xml），英文版先用 _e
        rows.append([
            tag(b, 'name_c') or tag(b, 'name_s') or tag(b, 'name_e'),
            tag(b, 'address_c') or tag(b, 'address_s') or tag(b, 'address_e'),
            round(lat, 6), round(lon, 6),
            tag(b, 'openHr_c') or tag(b, 'openHr_s') or tag(b, 'openHr_e'),
            'FEHD',
        ])
    return rows


def geocode(station: str, cache: dict) -> tuple[float, float] | None:
    if station in cache:
        c = cache[station]
        return (c['lat'], c['lon']) if c else None
    q = urllib.parse.quote(f'{station} Station, Hong Kong')
    url = f'https://nominatim.openstreetmap.org/search?q={q}&format=json&limit=5'
    try:
        d = json.loads(get(url))
    except Exception:
        d = []
    time.sleep(1.1)                       # Nominatim policy: max 1 req/s
    # 同名地區（例如 Central / To Kwa Wan）會排前面，優先真正車站
    d.sort(key=lambda r: r.get('type') not in ('station', 'train_station', 'bus_station'))
    hit = {'lat': float(d[0]['lat']), 'lon': float(d[0]['lon'])} if d else None
    cache[station] = hit
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(cache, ensure_ascii=False), encoding='utf-8')
    return (hit['lat'], hit['lon']) if hit else None


def mtr() -> list[list]:
    page = get(MTR_URL).decode('utf-8', 'replace')
    page = re.sub(r'<!--.*?-->', '', page, flags=re.S)   # 第二個表（商場）喺註解內，唔要
    m = re.search(r'<table[^>]*>(.*?)</table>', page, re.S)
    table = m.group(1) if m else page                       # 第一個表 = 站內洗手間
    cache = json.loads(CACHE.read_text(encoding='utf-8')) if CACHE.exists() else {}
    rows, seen = [], set()
    # each row: <td>StationName</td><td>Location text</td>  (lines with 2+ <td>)
    for tr in re.findall(r'<tr[^>]*>(.*?)</tr>', table, re.S):
        cells = [re.sub(r'<[^>]+>', ' ', c) for c in re.findall(r'<td[^>]*>(.*?)</td>', tr, re.S)]
        if len(cells) < 2:
            continue
        name, where = (re.sub(r'\s+', ' ', cells[0]).strip(), re.sub(r'\s+', ' ', cells[1]).strip())
        if not name or not where or 'Line' in name or name in seen or name == 'Station':
            continue
        latlon = geocode(name, cache)
        if not latlon:
            continue
        seen.add(name)
        rows.append([f'{name} 站', f'站內洗手間：{where}', round(latlon[0], 6), round(latlon[1], 6), '車站開放時間', 'MTR'])
    return rows


def main() -> int:
    rows = fehd() + mtr()
    rows.sort(key=lambda r: (r[5] != 'FEHD', r[0]))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(rows, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    kinds = {r[5] for r in rows}
    print(f'wrote {len(rows)} toilets -> {OUT} ({OUT.stat().st_size:,} bytes) kinds={sorted(kinds)}')
    return 0 if rows and kinds == {'FEHD', 'MTR'} else 1


if __name__ == '__main__':
    sys.exit(main())
