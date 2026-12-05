# 巴士到 by BM · Bus ETA PWA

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

## 收藏

兩種，都存喺 localStorage（`buseta.saved.v2`）：

- **路線＋站**（撳路線右邊 ☆）：首頁「我嘅班次」一行一條線，顯示下一至三班；撳入去係該路線全部站，並自動捲到、highlight 你嗰個站。
  同一路線釘咗多過一個班次（唔同方向、或者唔同站）時，預設合併成一組：路線號做組頭，
  下面每個方向／站各一行（`→`／`←` + 目的地 + 站名）。
  想返一行一條，喺首頁最底「同一路線合併」開關熄佢（存 `buseta.prefs.v1`）。
- **成個站**（撳站名右上大 ☆）：首頁一張卡，顯示該站最快嘅 5 條線；每行都可以撳入該路線嘅站序。

舊版（只有收藏站）嘅資料會自動升級一次，之後 `buseta.saved.v1` 會被移除。

## 站點合併同去重

同公司、同名、相距 ≤150 m 嘅站會合併成一張卡（例如「馬鞍山市中心」6 個月台 → 一張卡顯示所有路線），
所以唔會出現 6 個同名搜尋結果、亦唔會漏咗其他月台嘅車。合併喺前端 `buildGroups()` 做，唔算改動原始資料。

同一班車經常被報兩次（九巴 `service_type` 1／3、或者同一路線經兩個月台），時間會差 3–100 秒。
所以合併後嘅 ETA 會做去重：**只有來自唔同來源、相差 ≤150 秒** 嘅紀錄才算同一班車，保留最早嗰個；
同一個來源相隔一分鐘嘅兩班車係真嘅，唔會被合併。

## 路線站序嘅行車時間估算

路線頁每站右邊顯示「由第一站到呢度大約幾多分」，全部係估算，唔係官方班次表：

- 逐段（相鄰兩站）計算：如果同一段兩邊站嘅 ETA 名單有合理配對（時間差喺該段距離對應嘅 8–45 km/h 範圍內），取中位數做該段行車時間
- 冇 ETA（深宵、尾班車已過）就退回用距離估算：約 21 km/h + 每站少少上落客時間
- 總時間 = 逐段相加；頁首顯示「全程約 X 分」
- 由收藏班次撳入嚟（有 ?s= 站）時，每站右邊多一行綠色「＋N 分」，係由**你嗰個站**起計；
  頁首同時顯示「由呢站去總站約 X 分」。highlight 之前嘅站唔顯示（因為已經過咗）

已釘班次同站點每 15 秒自動更新一次。

## 設定頁

header 右上齒輪 → `#/settings`，設定存 `buseta.prefs.v1`：

- **顯示天氣**：header 下顯示香港天文台即時氣溫／濕度／警告（沙田站，CORS 開放，10 分鐘 cache）
- **同一路線合併**：同一路線嘅唔同方向／站合併成一組
- **站名排前**：我嘅班次入面，站名做主行、目的地做副行（預設開；熄咗回復目的地行先）
- 版本號 + 一鍵「重新載入」（清 service worker + cache）

`?geo=22.4246,114.2316` 可以直接將位置釘死（測試或分享固定位置用）。

## 搜尋排序

地點關鍵字（例如「沙田」「馬鞍山」）會同時搵九巴同城巴路線：先按匹配程度排序（路線號完全符合 > 前綴 > 目的地 > 起點），
再按路線號排；每一間公司最多 20 條（合共最多 40），避免九巴一次佔滿所有位（之前就係咁，城巴永遠唔出現）。
同路線同方向只會出現一次（九巴 service_type 1/3 會 dedupe）。
城巴路線資料係「一條線一個起訖」，所以反方向會自動對調起點／終點顯示。

## 兩地搜尋

搜尋框打兩個地名（空格、逗號、全角逗號、頓號分隔，例如「屯門 美孚」）會列出**同時途經兩地**嘅路線：
逐條路線掃佢嘅站序，兩個關鍵字都要喺站名出現；結果顯示匹配到嘅站名同站序（#7 = 第 7 站），
按「行車方向同你輸入次序一致」優先排序，最多列 20 條（標題顯示總數）。
撳入去路線頁時會 highlight 第一個地名嗰個站。

## 地圖

站名右邊有「地圖」掣（細地圖釘圖示），開 Google Maps universal link
（`google.com/maps/search/?api=1&query=<lat>,<lng>`，取同一站組各月台嘅中心點），
手機上會直接開 Google Maps app。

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
