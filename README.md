# 巴士到站 · Bus ETA PWA

香港巴士實時到站時間，九巴（KMB）+ 城巴（Citybus）。純靜態 PWA，無 build step、無後端、無 key。

## 檔案

```
index.html            版面
app.css               樣式（淺色／深色自動跟系統）
app.js                全部邏輯：資料載入、站點合併、ETA、搜尋、路由
sw.js                 service worker：app shell 離線、API 網絡優先＋快取保底
manifest.webmanifest  PWA manifest（standalone、圖示）
icons/                icon-192 / icon-512 / maskable / apple-touch
data/index.json       壓縮後的站＋路線資料（~1.4 MB，gzip 後 ~330 KB）
build_data.py         重新抓 data.gov.hk 資料並打包（需要時才跑）
preview/              手機尺寸截圖
```

## 本地預覽

```bash
cd /opt/data/projects/bus-eta
python3 -m http.server 8731
# 開 http://127.0.0.1:8731/
```

## 資料來源（全部 CORS 開放，瀏覽器可直接呼叫）

| 用途 | Endpoint |
|---|---|
| 九巴站點資料（一次過） | `data.etabus.gov.hk/v1/transport/kmb/stop/` |
| 九巴路線／站序（一次過） | `.../kmb/route/`、`.../kmb/route-stop/` |
| 九巴某站所有路線 ETA | `.../kmb/stop-eta/{stop_id}` |
| 城巴路線／站序／站名（一次過） | `rt.data.gov.hk/v2/transport/citybus/{route,route-stop,stop}` |
| 城巴 ETA | `rt.data.gov.hk/v2/transport/citybus/eta/CTB/{stop_id}/{route}` |

注意：城巴 ETA 路徑係 **stop 先、route 後**（官方 spec 7. ETA API），調轉會回 200 但 `data: []`。

## 站點合併

同公司、同名、相距 ≤150 m 嘅站會合併成一張卡（例如「馬鞍山市中心」6 個月台 → 一張卡顯示所有路線），
所以唔會出現 6 個同名搜尋結果、亦唔會漏咗其他月台嘅車。合併喺前端 `buildGroups()` 做，唔影響原始資料。

## 更新路線資料

```bash
python3 build_data.py     # 約 2 分鐘，重新寫 data/index.json
```

巴士路線改動唔頻密，一年跑幾次就夠。

## 未包括

- 綠色小巴（data.etagmb.gov.hk 冇 `Access-Control-Allow-Origin`，瀏覽器直接打唔到）
- 港鐵、輕鐵、渡輪
- 九巴 MTR 轉乘／票價

要加小巴就要一個自家 proxy（例如 Cloudflare Worker）幫手加 CORS header。

## 部署

任何靜態 HTTPS host 都可以（GitHub Pages / Cloudflare Pages / Netlify / Vercel）。
`sw.js` 對同源檔案採網絡優先，所以重新部署後用戶即刻拿到新版，唔會卡住舊 cache。
