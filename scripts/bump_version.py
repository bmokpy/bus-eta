#!/usr/bin/env python3
"""Bump the app version everywhere it is duplicated.

Usage: python3 scripts/bump_version.py 63

Updates app.js BUILD, index.html <meta name="app-build">, the ?v= query on
app.css / app.js (so GitHub Pages' 10-minute HTTP cache can never serve stale
assets) and the service-worker cache names.
"""
import re
import subprocess
import sys
import pathlib

args = [a for a in sys.argv[1:] if not a.startswith('-')]
skip_tests = '--skip-tests' in sys.argv
ver = (args[0] if args else '').strip().lstrip('v')
if not ver:
    sys.exit('usage: bump_version.py <version> [--skip-tests]')

if not skip_tests:
    print('running routing tests (scripts/test_routing.py)…')
    rc = subprocess.call([sys.executable, 'scripts/test_routing.py'],
                         cwd=pathlib.Path(__file__).resolve().parent.parent)
    if rc == 1:
        sys.exit('routing tests FAILED — version NOT bumped (use --skip-tests to override)')
    if rc == 2:
        print('routing tests skipped (no browser here) — run #/selftest in the app before shipping')

root = pathlib.Path(__file__).resolve().parent.parent
tag = f'v{ver}'

js = (root / 'app.js').read_text()
js = re.sub(r"const BUILD = 'v\d+';", f"const BUILD = '{tag}';", js, count=1)
(root / 'app.js').write_text(js)

html = (root / 'index.html').read_text()
html = re.sub(r'<meta name="app-build" content="v\d+">',
              f'<meta name="app-build" content="{tag}">', html, count=1)
html = re.sub(r'app\.css\?v=\d+', f'app.css?v={ver}', html)
html = re.sub(r'app\.js\?v=\d+', f'app.js?v={ver}', html)
html = re.sub(r'lib/fare\.js\?v=\d+', f'lib/fare.js?v={ver}', html)
html = re.sub(r'lib/food\.js\?v=\d+', f'lib/food.js?v={ver}', html)
html = re.sub(r'lib/parking\.js\?v=\d+', f'lib/parking.js?v={ver}', html)
(root / 'index.html').write_text(html)

sw = (root / 'sw.js').read_text()
sw = re.sub(r'buseta-shell-v\d+', f'buseta-shell-v{ver}', sw)
sw = re.sub(r'buseta-runtime-v\d+', f'buseta-runtime-v{ver}', sw)
(root / 'sw.js').write_text(sw)

print(f'bumped to {tag}')
