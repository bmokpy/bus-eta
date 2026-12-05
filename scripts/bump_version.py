#!/usr/bin/env python3
"""Bump the app version everywhere it is duplicated.

Usage: python3 scripts/bump_version.py 63

Updates app.js BUILD, index.html <meta name="app-build">, the ?v= query on
app.css / app.js (so GitHub Pages' 10-minute HTTP cache can never serve stale
assets) and the service-worker cache names.
"""
import re
import sys
import pathlib

ver = sys.argv[1].strip().lstrip('v')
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
(root / 'index.html').write_text(html)

sw = (root / 'sw.js').read_text()
sw = re.sub(r'buseta-shell-v\d+', f'buseta-shell-v{ver}', sw)
sw = re.sub(r'buseta-runtime-v\d+', f'buseta-runtime-v{ver}', sw)
(root / 'sw.js').write_text(sw)

print(f'bumped to {tag}')
