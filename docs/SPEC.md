# Photo Backup 備份控制程式 — 規格計畫（Mockup 階段）

版本：0.3（2026-12-20）｜狀態：Phase 1～3 已實作並通過測試（見 §7）
Mockup：`mockup/index.html`（單檔互動原型，用瀏覽器開啟即可操作鍵盤瀏覽）

---

## 1. 目標與範圍

做一支 macOS Electron App，把散在 iCloud 相簿與各資料夾的照片，增量備份到指定外接碟，
並依 **年份 / 日期 / 機種** 整理，同時偵測重複照片、建立可查詢的 index 供瀏覽。

- ✅ 來源：Apple Photos 圖庫（含 iCloud Library）、使用者指定的資料夾（可遞迴）
- ✅ 備份：增量複製、途中可取消、重跑自動略過已完成 
- ✅ 分類：`YYYY/YYYY-MM-DD/<機種>/`，例如 `2006/2006-12-25/SONY A7/`
- ✅ 重複偵測：內容完全相同（hash）＋畫面幾乎相同（perceptual hash）兩層
- ✅ Index + 瀏覽：SQLite 索引，網格瀏覽，鍵盤方向鍵全程操作（比 Quick Look 更方便）
- ❌ 非目標（MVP）：寫回／修改 iCloud 圖庫、刪除來源端照片、跨平台（Windows/Linux）、手機 App、雲端同步

## 2. 參考專案沿用（apple_container_gui）

參考專案：`/Users/hideman/code/apple_container_gui`（MIT License，作者 cplus02）。
沿用它的既有做法，不另發明一套：

| 參考專案做法 | 本專案沿用方式 |
|---|---|
| Electron + 原生 JS（CJS），無前端框架 | 同樣 `electron/main.js` + `src/renderer/` 原生 JS |
| `hiddenInset` 標題列、側欄毛玻璃（vibrancy）、淺/深色跟隨系統 | 直接沿用同參數 |
| `styles.css` CSS 變數系統（sidebar 232px、accent `#0a74f0`、SF 字型） | 複製變數與元件（側欄、page-head、toolbar、seg、searchbox、stats、modal）改主題色 |
| FontAwesome 圖示、彩色 `.ico` 方塊（`--c` 依頁面配色） | 每頁選一代表色 |
| preload `contextIsolation` + `ipcMain.handle` 指令白名單（allowlist `spawn`） | 備份/掃描/exif 等背景工作同樣走白名單 + 串流回報（`cli:data` 模式） |
| 左下 env badge 顯示環境狀態 | 顯示「圖庫已連線 / 全磁碟存取權限」狀態 |
| i18n（`i18next`，zh-Hant 為主） | 沿用，zh-Hant 預設、en 次之 |
| electron-builder 打 DMG/ZIP | 同樣產出工作 |

## 3. 功能需求

### FR-1 來源（Sources）
- **Photos 圖庫**：自動偵測 `~/Pictures/Photos Library.photoslibrary`（或使用者另指的圖庫），讀清單、檔名、拍攝日期、機種、尺寸；本機沒有原圖時（iCloud 優化儲存）**由 App 自動觸發下載**後再備份（定案，見 §9）。
- **指定資料夾**：使用者選資料夾，遞迴掃描，支援 JPG/PNG/HEIC/RAW（CR2/NEF/ARW/DNG…）/影片（MOV/MP4，已定案納入，見 §9）。
- 來源可新增/停用/移除，停用不刪 index。

### FR-2 掃描與分類
- 拍攝日期（無 EXIF 也分得到，依序找）：① Photos 來源用 DB `ZDATECREATED`（匯入時已存，缺圖也查得到）；② 檔案 EXIF `DateTimeOriginal`（視為拍攝當地時間，不做時區換算）；③ 檔名內嵌日期（`IMG_20220120_153045`、`2022-01-20`、`Screenshot …` 等常見格式，需通過日期合法性檢查，避免序號誤判）；④ 檔案修改時間（最後備援，複製/下載過的檔案可能不準）。每筆資產記錄 `date_source`（db/exif/filename/mtime），檢視器資訊欄顯示，真無日期歸 `UNKNOWN_YEAR`。
- 機種：Photos 來源用 DB 的 `ZCAMERAMAKE/ZCAMERAMODEL`，資料夾來源用檔案 EXIF `Make + Model`（例：`SONY A7`、`Canon EOS R5`），做檔名安全清理（去 `/ :`、收斂空白）；無 EXIF 歸 `UNKNOWN_CAMERA`。
- 目標路徑：`<備份根>/<規則段落…>/<原檔名.副檔名>`。**規則可自訂，不是寫死**：設定頁提供 EXIF/metadata 欄位拖拉組合器，使用者把欄位拖進段落、段落以 `/` 串接，可增刪段落、拖曳段落排序、段落內加自訂文字，並有範本（預設 年/日期/機種、簡單、依種類、詳細含城市、扁平）一鍵套用；點按欄位等同拖入作用中段落（滑鼠拖不動時的備援）。
- 可用欄位 tokens：`YYYY MM DD DATE(YYYY-MM-DD) YM(YYYY-MM) MAKE MODEL CAMERA(Make+Model) LENS CITY(GPS 城市) KIND(照片/影片/RAW/Live/截圖) SRC(來源名) FILENAME EXT`，段落內可混入任意字面文字元素，同段落元素直接串接（例：`YYYY` + 文字 `-` + `MM`）。檔案名（含副檔名）固定附加在目錄路徑最後。
- 每個 token 有 fallback：日期類依上述來源鏈（DB→EXIF→檔名→修改時間）、機型無 EXIF 歸 `UNKNOWN_CAMERA`、城市無 GPS 歸 `UNKNOWN_CITY`、鏡頭歸 `UNKNOWN_LENS`；所有值做檔名安全清理（去除 `/:*?"<>|`、收斂空白）。
- 規則即時預覽（以範例照片的 EXIF 生成完整路徑，含無 EXIF 與影片範例）與驗證警告：空段落、段落完全重複、無日期欄位、無機種欄位；有警告時備份前需確認。規則存入 settings 的 `rule_template`（JSON：段落陣列，元素為 token 或文字）。「城市」token 需 GPS 反查地名（Phase 0 評估離線資料或座標代用），無資料時走 fallback。
- 預設值（新使用者）仍是 `YYYY/YYYY-MM-DD/機種`，例：`2006/2006-12-25/SONY A7/IMG_0001.jpg`。
- 同名不同內容：加尾碼 ` (1)`, ` (2)`，絕不覆蓋既有檔案。

### FR-3 備份作業
- **備份位置選擇（必填）**：使用者須先選備份目標目錄——設定頁「備份目標目錄」以原生對話框選擇，備份來源頁在開始前再次顯示目前目標並可「變更…」；未選擇（或路徑不存在/不可寫）時禁止開始備份並提示。畫面同步顯示目標路徑與所屬磁碟剩餘空間。預設建議：有外接碟時優先 `/Volumes/<外接碟>/photo_backup`，否則 `~/Pictures/PhotoBackup`。目標目錄不得位於來源資料夾之內（避免遞迴複製）；變更目標後，index 中已備份者須以新路徑重新核對（對不上視為未備份）。
- 流程：掃描 → 快速檢查（路徑+size+mtime）→ 算 SHA-256 比對 index → 複製未備份者 → 更新 index。
- **雙軌並行（2026-12-20 定案）**：Photos 來源分兩條 lane 同時跑——「下載 lane」用 AppleScript 依 UUID 匯出缺圖，「複製 lane」處理本機已有原圖與剛下載完成的檔案；下載完成立刻排進複製佇列，**不必等下載全部跑完才開始備份**。佇列分開計數：本機已有資產一條、剛下載完成待複製的另一條，**背壓只算後者**（上限 40），否則本機資產一多就會把下載 lane 卡到最後才開跑（已修正並加回歸測試）。複製 lane 優先取「剛下載好」的檔案，讓兩條 lane 真正交替；下載同時數固定 1（Photos 一次只能服務一個 AppleScript 匯出）；匯出的中繼檔在備份成功後清除（圖庫本身同時也會下載原圖）。
- 備份前檢查目標碟可用空間（預估量 = 待備份檔案總大小，含缺圖下載量），不足即停並顯示缺口。
- **目標磁碟未連接（外接碟不常時在線）**：選取目標時記錄磁碟卷宗 UUID，開始寫入前驗證該掛載點仍屬於同一卷宗——外接碟沒接時，路徑不存在就直接擋下並顯示「未連接」，**絕不自動改寫到其他位置、也不在內建碟上建立同名路徑**（避免 `/Volumes/BACKUP` 未掛載時被當成本機資料夾誤寫）。**判定順序（實作定案）**：① 用 `df -P` 解析路徑所屬的**掛載點**（`diskutil info` 只認掛載點，給子目錄會回 "Could not find disk"，這是「明明插著卻抓不到」的元凶）→ ② 目標目錄不存在時，**只有在 `/Volumes/<碟>` 已存在（＝碟已掛載）或路徑不在 `/Volumes` 底下**才自動建立，並先核對卷宗 UUID 才建，避免在外接碟沒接時於內建碟建立同名路徑 → ③ 檢查可寫入 → ④ UUID 相符才算可用。

**不要第一次檢查失敗就判定不可用**（外接碟從插上到掛載完成需要數秒到數十秒）：畫面首次檢查先等 `targetCheckWaitMs`（預設 4 秒）並顯示「檢查備份目標…」的黃燈；按「重新檢查」最多等 20 秒；開始備份前最多等 `targetWaitMs`（預設 60 秒），期間顯示「等待備份目標上線…（Ns）」，接上就自動繼續。**背景每 5 秒重試（`targetPollMs`），碟上線後自動恢復、不需使用者重新指定目標**；等超過 2 分鐘才轉紅燈「未連接」。燈號語意：綠＝可用、黃＝等待／檢查中、紅＝逾時仍找不到。
- **中途拔除/斷線**：逐檔先寫暫存檔、驗 size 後改名；寫入報錯（含裝置消失）即停 job、run 標「中斷」、已完成檔保留、當前檔維持待備份，殘留暫存檔下次續跑時清理；重連後一鍵續跑。
- **離線期間仍可瀏覽**：index 與縮圖快取在本機，離線時照常瀏覽，資產區分「已備份（目標卷宗）」與「待備份」；同時間只有一個作用中目標，但每筆已備份資產記錄其目標卷宗 UUID，日後可支援 A/B 輪替碟。
- 工作可取消、可續跑。**進度分軌顯示**：備份列「已處理／總數（%）」、下載列「已下載／總數（%）」，沒有缺圖時下載列自動隱藏；log 為選擇開啟（預設收起，標題旁顯示最後一行摘要，按「顯示記錄」展開）。
- 取消時下載 lane 與複製 lane 都會停：已複製的檔案保留、已完成的下載計入進度，重跑時自動續傳。
- 複製採「先複製到暫存檔、驗 size/hash 後改名」避免中斷留下半檔。

### FR-4 重複偵測
- **完全重複**：SHA-256 相同 → 同一組。
- **近似重複**：以 dHash（64-bit 感覺雜湊）Hamming 距離 ≤ 可設定門檻（預設 6）且尺寸相近 → 疑似同圖不同存（例：LINE 傳過的壓縮版、改名版）。
- 介面：一組並排兩張比對，顯示大小/日期/解析度差異，由使用者選「保留哪張」；**來源端（iCloud／原資料夾）一律不刪**，允許在備份目標區勾選刪除，刪除前二次確認（定案，見 §9）。

### FR-5 Index 與瀏覽
- UI 版面要求見專案 `AGENTS.md`（按鈕對齊、文字單行不撐版面、長路徑尾端截斷並以 tooltip 顯示全文），所有頁面皆適用。
- SQLite index（見 §5），存來源、原路徑、目標路徑、hash、phash、EXIF、備份狀態、縮圖路徑。
- 瀏覽頁：依 年份 → 日期 → 機種 分組，搜尋（檔名/機種/日期範圍），兩組篩選可疊加：狀態（全部/未備份/重複/我的最愛）＋種類（全部種類/照片/影片/RAW/Live Photo/截圖）。
- **檢視模式三種**（工具列切換，鍵盤 1/2/3，V 循環）：大網格（看圖優先）、小網格（快速掃描多張）、列表（縮圖＋檔名/路徑/種類/尺寸/大小/狀態，方向鍵上下逐列移動）。切換模式保留目前選取與篩選。
- **種類定義**：依副檔名＋EXIF/metadata 判定並寫入 index 的 `kind` 欄位——photo（JPG/PNG/HEIC 一般照片）、video（MOV/MP4）、raw（ARW/CR2/NEF/DNG…，與同名 JPG 成對時分開列但同組顯示）、live（HEIC/JPG＋MOV 配對，只算一張）、screenshot（PNG 截圖）。未知歸 photo。
- **樹狀側欄（Tree View）**：瀏覽頁左側常駐側欄，依 年份 → 日期 → 機種 三層樹顯示，節點帶張數；點任一節點即篩選右側照片（年份=該年全部、日期=該天全部、機種=該天該機種），「全部照片」清除篩選。支援展開/收合與全部展開/收合；樹的計數隨種類/狀態/搜尋篩選即時更新，但樹篩選本身不影響計數。鍵盤：側欄聚焦時 ↑↓ 移動並即時篩選、→ 展開、← 收合或回上層、Enter/Space 套用、Esc 回到網格。
- 大量照片用虛擬化捲動（virtual scroll），縮圖走快取，不一次載全部原圖。列表檢視只畫可見列；網格每次渲染 240 張，往下捲自動續載。
- **預覽（實作定案）**：縮圖快取在 `userData/thumbs`（320px）；檢視器用原檔，Chromium 解不開的格式（HEIC/HEIF/TIFF/RAW）自動改用 `userData/previews` 的 1600px JPEG 預覽（sharp，HEIC/RAW 走 macOS `sips` 後援）。影片用 Chromium 內建解碼：網格顯示首格（`<video preload=metadata src=...#t=0.4>`），解不開時回退成「▶ 無法預覽」佔位符；檢視器用原生播放控制。檢視器縮圖條顯示真實縮圖、點擊可跳轉，並預先載入前後各一張。
- 點任一照片或按 **Space（同 macOS Quick Look：按一次開預覽、再按一次關）**／Enter 開大圖檢視器，可在 Info 欄看 EXIF、種類、來源、備份位置，右鍵「在 Finder 顯示」。檢視器中 Space 與 Esc 都關閉並回到原選取位置。

### FR-6 鍵盤瀏覽（比 Quick Look 更方便，重點）
| 情景 | 按鍵 | 行為 |
|---|---|---|
| 網格 | ↑ ↓ ← → | 依網格方向移動選取（↑↓=上下排同欄、←→=左右張） |
| 網格 | Space | 開大圖檢視器（同 macOS Quick Look） |
| 檢視器 | Space | 關閉檢視器回到網格（同 macOS Quick Look，再按一次關） |
| 網格 | Enter | 開大圖檢視器 |
| 網格 | 1 / 2 / 3 | 切換檢視模式：列表 / 小網格 / 大網格 |
| 網格 | V | 循環切換檢視模式（大網格→小網格→列表） |
| 網格 | ⌘F | 跳到搜尋框 |
| 樹狀側欄 | ↑ ↓ | 移動年/日期/機種節點並即時篩選右側 |
| 樹狀側欄 | → | 展開節點（已展開則移到第一個子節點） |
| 樹狀側欄 | ← | 收合節點（已收合則移到上層節點） |
| 樹狀側欄 | Enter / Space | 套用此節點篩選（全部照片清除篩選） |
| 樹狀側欄 | Esc | 焦點回到照片網格 |
| 檢視器 | → / ↓ | 下一張 |
| 檢視器 | ← / ↑ | 上一張 |
| 檢視器 | PgUp / PgDn | 前/後 10 張 |
| 檢視器 | Home / End | 第一張 / 最後一張 |
| 檢視器 | I | 切換 EXIF 資訊欄 |
| 檢視器 | + / − / 0 | 放大 / 縮小 / 還原 |
| 檢視器 | F | 標記我的最愛 |
| 檢視器 | D | 標記為重複候選 |
| 檢視器 | Esc | 關閉回到網格（保留選取位置） |

畫面比照原生 App：無說明文字、無說明圖示，頁首僅標題與動作按鈕；快捷鍵對照表只放在設定頁底部。Mockup 已實作其中核心：樹狀側欄三層篩選（點按＋鍵盤）、方向鍵移動、Space 開／關檢視器（檢視器中再按 Space 關閉）、1/2/3 與 V 切換大網格／小網格／列表、種類篩選、檢視器內 ↑↓←→ 切換、PgUp/PgDn、I 資訊欄、Esc 返回。

## 4. iCloud 圖庫讀取方案（先講成熟方案，不自己發明）

三個方案比較（Phase 0 先實測再定案）：

| 方案 | 做法 | 優點 | 缺點 |
|---|---|---|---|
| **A. osxphotos（社群成熟工具）** | App 內嵌/呼叫 Python 套件 `osxphotos` CLI 讀圖庫匯出；`--download-missing` 用 AppleScript 驅動 Photos 下載 iCloud 原圖 | 最成熟，處理過各種圖庫版本、可讀 metadata/相簿 | 需打包 Python sidecar 或要求使用者先安裝；官方標示 macOS 26.x 尚未完整支援（本機為 27.3，須實測） |
| B. 自讀 `Photos.sqlite` + `originals/` | 直接查圖庫資料庫表（ZASSET 等）並複製 originals 資料夾檔案 | 快、無相依、唯讀 | Schema 隨 macOS 大版變動脆弱；iCloud 優化儲存時原圖不在本機，要自己想辦法觸發下載 |
| C. AppleScript 匯出 | 用 osascript 叫 Photos app 匯出 | 一定能拿到雲端原圖 | 慢、不穩、無 metadata 細節 |

**建議（Phase 0 POC 後修訂）**：定義 `SourceProvider` 介面，MVP 先以「資料夾來源」打通備份全流程；
Photos 來源改以 **B（直讀本機 DB）為主**——2026-12-20 POC 已在本機 macOS 27.3 驗證（見 `poc/README.md`）：
清單、日期、機種（`ZEXTENDEDATTRIBUTES` 涵蓋 86.9%）、原始檔名、原圖路徑都讀得到，Node 內建 `node:sqlite` 亦可直讀。
原圖僅 65.5% 在本機（影片 0%，缺圖約 331 GB），但**缺圖下載已驗證**（`poc/download_missing_poc.py`，2026-12-20）：AppleScript 以 UUID 指定單張、`using originals true` 匯出，JPEG/RAW/HEIC/影片四種類型皆成功觸發下載、匯出檔與圖庫原圖 SHA-256 一致且大小合於 DB，單張約 1.5–2.6 秒。未驗證的是批次吞吐（清單一次匯出），Phase 2 補測後定全量策略；不必綁 osxphotos sidecar。

注意：讀圖庫需要 macOS「全磁碟存取（Full Disk Access）」授權給本 App，
UI 需有引導畫面（env badge 紅燈時說明去哪裡開）。

## 5. 資料模型（SQLite）

```
sources      id, kind(photos|folder), path, label, enabled, last_scanned_at
assets       id, source_id, source_path, filename, size, mtime,
             sha256, phash, width, height, captured_at, camera_make, camera_model,
             dest_path, dest_volume_uuid, backup_status(pending|done|duplicate|failed), kind(photo|video|raw|live|screenshot), favorite
duplicates   group_id, asset_id, kind(exact|similar), distance, decision(keep|drop|null)
runs         id, source_id, started_at, finished_at, total, copied, skipped, failed, note
settings     key, value（備份根目錄 backupRoot、目標卷宗 UUID backupVolumeUUID、rule_template 備份規則 JSON、dHash 門檻、是否含影片…）
```
索引：`assets(captured_at)`, `assets(sha256)`, `assets(camera_model)`, `assets(backup_status)`。

## 6. 架構

```
Electron Main
 ├─ SourceProvider: FolderProvider / PhotosProvider(osxphotos adapter)
 ├─ Scanner（遞迴掃描、EXIF 讀取）
 ├─ Hasher（SHA-256 + dHash）、Thumbnail（縮圖快取）
 ├─ BackupJob（佇列、取消、進度事件串流 IPC）
 ├─ Index DB（SQLite）
 └─ IPC 白名單（沿用參考專案 preload 模式）
Renderer（原生 JS，沿用參考專案版面）
 總覽 / 備份來源 / 照片瀏覽 / 重複照片 / 備份記錄 / 設定
```

程序外相依（實作定案）：
- **DB**：Node 內建 `node:sqlite`（Electron 45 / Node 24 可用），免原生編譯。
- **縮圖/dHash**：`sharp` 0.35（N-API 預編譯，**不需 electron-rebuild**；打包時 asarUnpack）。
  HEIC 的 HEVC 與多數相機 RAW 不在 sharp 預編譯解碼範圍，改走 macOS 內建 `sips` 轉 JPEG 後援（已實測 HEIC/DNG 可出縮圖與 dHash）。
- **EXIF**：自寫解析器（JPEG APP1 / TIFF 基底 RAW），HEIC 走 sharp metadata 取得 EXIF buffer。

## 7. 分階段計畫

| 階段 | 內容 | 驗收 |
|---|---|---|
| Phase 0 探勘 | 本機讀取 POC（`poc/`）：直讀圖庫 DB、相機欄位來源、原圖本機存在率、Node 讀取可行性；缺圖單張下載已驗證、批次吞吐待 Phase 2 探勘 | ✅ 已完成（2026-12-20）：清單與機種可直讀、原圖本機僅 65.5%（影片 0%），下載路徑未驗證 |
| Phase 1 MVP | 資料夾來源掃描 + 備份（預設 YYYY/YYYY-MM-DD/機種，可自訂拖拉規則）+ index + 總覽/記錄頁 | ✅ 完成（2026-12-20）：52 項單元／整合測試；E2E 驗證分類路徑、重跑全略過、同名加尾碼、dedupe、取消、目標未連接擋下 |
| Phase 2 | Photos 來源（清單+缺圖下載）、重複偵測（exact+similar） | ✅ 完成（2026-12-20）：直讀圖庫 36,444 筆／缺圖 11,988 筆、Live Photo 897 組（MOV 成組備份）；AppleScript 單張下載沿用 POC；重複頁可勾選刪除備份區副本。**全量批次下載吞吐未實測**（單張已驗證，實務為長時間作業、可取消） |
| Phase 3 | 瀏覽器打磨（虛擬捲動、完整鍵盤流）、打包 DMG | ✅ 完成（2026-12-20）：列表虛擬捲動、網格累加渲染、縮圖快取、鍵盤流；`npm run dist` 產出 DMG 123MB／ZIP 120MB（未簽章，見 docs/PACKAGING.md）。App 圖示仍為 Electron 預設 |

## 8. 風險

- **macOS 27 圖庫 schema 未知**：osxphotos 官方僅標示至 26.1 大致可用、27 未完整支援 → Phase 0 必測。
- **iCloud 原圖未下載**：強制下載大量照片耗時耗流量，需進度與可取消，並尊重「優化儲存」設定。
- **TCC 權限**：未授權全磁碟存取時圖庫讀不到，UI 要明確引導，不是默默失敗。
- **Live Photo / RAW+JPG 配對、影片**：同名不同副檔名需成對處理，避免備份一半。
- **時區**：EXIF 時間以拍攝當地時間原樣分類，不換算 UTC，否則跨國照片日期會錯位。
- **目標碟空間不足**：備份前先算總量再開工。
- **外接碟不在線/中途拔除**：以卷宗 UUID 核對掛載、逐檔暫存改名、job 可續跑；未連接時不寫入、不改投其他碟。

## 9. 已定案決策（2026-12-20 使用者回覆）

| # | 問題 | 決策 |
|---|---|---|
| 1 | iCloud 缺圖 | **App 自動觸發下載**（AppleScript 匯出），下載階段可先跑、複製階段等碟；進度可見且可取消 |
| 2 | 影片 | **納入**備份與分類（MOV/MP4），Live Photo 的 MOV 與照片配對成組、只算一張 |
| 3 | 重複處理 | 來源端一律不刪；**允許在備份目標區勾選刪除**，刪除前二次確認 |
| 4 | 預設目標路徑 | **`/Volumes/BACKUP/photo_backup`**（本機已驗證可用，卷宗 UUID 核對） |
| 5 | osxphotos | 若啟用 osxphotos 備援則**內嵌 sidecar**；主路徑維持 POC 驗證過的「直讀 Photos DB + AppleScript 匯出」（詳 §4） |
| 6 | 排程 | **先手動按鈕**，不做排程；架構保留日後加排程的空間 |

> 決策 5 補充：開放問題原意是「osxphotos 要不要內嵌」。經 Phase 0 POC 驗證，本專案主要讀取路徑已不需要 osxphotos（直讀 DB 取得清單＋AppleScript 取原圖），因此**不預設內嵌 Python sidecar**以維持體積與免安裝；若 Phase 2 遇到 schema 相容問題再啟用 osxphotos 備援，屆時採內嵌。

## 10. 驗證方式（實作階段）

- 用假 EXIF 測試圖（已知日期/機種/重複組）跑掃描→備份→index 斷言。
- 同名不同內容、無 EXIF、空間不足、取消續跑等邊界案例各一。
- 瀏覽器鍵盤流逐項對照 §3 FR-6 清單手測。

## 11. 移機與資料還原（2026-12-20 實作）

- **索引位置**：`~/Library/Application Support/photo-backup/index.db`（縮圖在 `thumbs/`、大圖預覽在 `previews/`、匯出暫存在 `photos-staging/`，備份結束即清）。
- **換電腦的三種做法**（設定頁 › 資料庫與移機）：
  1. **匯出／匯入資料庫**：舊機「匯出資料庫」產生單一 `.db`，新機「匯入資料庫」覆蓋（現有檔會先備份成 `index.db.bak-時間戳`）。匯入時自動把 `/Users/<舊帳號>` 前綴改寫成本機家目錄；`photos://<uuid>` 身分不動。
  2. **從備份目標重建索引**：不搬資料庫也可以，掃描備份目標把既有檔案登記成「已備份」（可選是否計算 SHA-256，大庫可關掉加速）。掃描來源時會依規則算出相同目標路徑，命中就略過，不會產生 ` (1)` 重複檔。
  3. **只搬外接碟**：直接重跑備份，靠「目標路徑 + 大小相同」判定已備份（不需索引）。
- **注意**：
  - Photos 圖庫的 UUID 是「每個圖庫一份」，新機的圖庫必然是新的 → 需重新加入 Photos 來源；已備份的檔案仍靠目標路徑比對接上。
  - 外接碟若同一顆（卷宗 UUID 相同）會直接認得；換碟需在設定頁重新指定目標。
  - 「目標路徑 + 大小相同即視為已備份」是速度取向的判定（不重算雜湊），若懷疑內容不同可先跑「重建索引（計算 SHA-256）」再用重複偵測比對。

## 12. 2026-12-20 第二輪：12 項缺口完成

| # | 項目 | 實作 |
|---|---|---|
| 1 | Live Photo 只算一張 | `assets.linked_to` 把 MOV 併到照片；清單／統計／每來源統計預設排除 `linked_to` 非空者（備份仍複製兩個檔） |
| 2 | 重複頁「保留哪張」 | 每張可勾「保留」，按「套用保留選擇」把其餘副本移到垃圾桶；另有「並排比較」大圖視窗 |
| 3 | 缺圖下載先行 | `runBackupLanes` 改為 lazy 目標：下載 lane 立刻開跑，複製 lane 於首次取件前才 `ensureTarget()` 等碟；碟逾時才擋下 |
| 4 | 速度／剩餘時間 | progress 事件帶 `rateBytesPerSec`、`etaMs`、`elapsedMs`，進度標題顯示「12.3 MB/s · 剩餘 4 分」 |
| 5 | 檢視器 `D` | 標記／取消重複候選（`assets.dup_marked`），瀏覽頁可篩選「重複候選」 |
| 6 | 排序 | 瀏覽工具列 8 種排序（日期新舊、檔名、大小、機種、種類） |
| 7 | 多選＋批次 | ⌘／Ctrl／Shift 點選，狀態列出現批次列：最愛、取消最愛、標記重複、移到垃圾桶、取消選取 |
| 8 | 失敗清單＋重試 | 失敗數顯示在「重試失敗（N）」按鈕；`assets:retryFailed` 把 failed 改回 pending 後重跑 |
| 9 | 快取清理 | 設定頁顯示縮圖／預覽快取大小，可一鍵清除（含記憶體快取） |
| 10 | i18n＋選單 | 中／英切換（導覽、頁標題、主要按鈕、表格表頭）；自訂 macOS 選單（驗證備份、清理快取、開啟備份目標、匯出／匯入資料庫） |
| 11 | 日期區間搜尋 | 工具列兩個日期輸入，與關鍵字／種類／狀態疊加 |
| 12 | 拖資料夾進 App | 視窗拖放（`webUtils.getPathForFile`）自動加入資料夾或 `.photoslibrary` 來源 |

### 重複偵測演算法（改版）
- 由 dHash 改為 **pHash（DCT 低頻 8×8、中位數門檻）**：對縮放與重壓更穩定（實測同圖縮小重壓漢明距離 2–14、不同圖 26–34）。
- 候選配對用 **LSH byte bucket**（64-bit 切成 8 個位元組；距離 < 8 時必有一組位元組相同）→ 避免 O(n²) 全比對。
- 分群改 **union-find 連通元件**：SHA-256 相同與 pHash 相似都當成邊，同一組就是同一張照片的所有副本（不再出現「A 屬於 exact 又屬於 similar」的重疊）。
- 尺寸與長寬比gating（任一邊差 > 30%、長寬比差 > 1.35 就不配對），DC 係數不參與中位數計算。
- 門檻預設 10（可在設定調整）。

### Schema 版本與遷移
- 使用 SQLite `PRAGMA user_version`：目前 **v2**。
- 舊資料庫（無 user_version）自動視為 v1，補上 `linked_to`、`dup_marked`、`missing_at`、`phash2` 欄位並建立索引；索引改在補欄位之後建立，避免舊庫缺欄位時失敗。
- 之後新增欄位只需往 `MIGRATIONS` 加一步，不需使用者重建索引。

### 目標檔案被手動刪除
- 新增 `core/verify.js`：檢查所有「已備份」記錄的 `dest_path` 是否存在且大小相符，不符就改回 `pending` 並記 `missing_at`。
- 觸發時機：① App 啟動後 4 秒背景檢查一次（目標可用才做）② 來源頁「驗證備份」按鈕 ③ 選單「驗證備份」。
- 重新備份時會照規則重新複製缺少的檔案（不會動到其他已備份項目）。

### 其他
- 刪除一律走 `shell.trashItem`（移到垃圾桶，可復原），且只限備份目標區。
- 打包維持 arm64（依使用者指示不再處理 Intel）。

### 掃描登記（2026-12-20 追加）
加入來源後會**在背景自動掃描並登記**（`db.registerAsset`）：檔案會以 `backup_status='pending'` 進入 index，所以瀏覽頁與「未備份」篩選立刻看得到；備份完成後轉為 `done`。
登記只更新檔案資訊（大小／日期／機種／種類），**不會覆蓋已備份狀態與目標路徑**，所以重掃不會把 done 打回 pending。
Photos 圖庫登記時 `source_path` 為 `photos://<uuid>`（影片為 `photos://<uuid>#video`），未下載前縮圖會顯示佔位符，備份時才下載。

## 13. 紅隊自審（2026-12-20）：發現並修正的問題

| 問題 | 影響 | 修法 |
|---|---|---|
| 瀏覽清單寫死 2000 筆上限 | 大庫時 2000 筆之後完全看不到 | 改伺服器端分頁（`PAGE_SIZE=300`），捲到底自動載入下一頁 |
| 樹狀側欄用「前 5000 筆」在 JS 累加 | 3 萬多筆時年份／日期／機種張數全部錯誤 | 新增 `db.treeCounts()` 聚合查詢（SQL GROUP BY），不受筆數上限影響 |
| 重複偵測的雜湊只在最後才回寫 | 中途取消＝整輪白跑 | `onHash` 每算完一張就 `setSha256/setPhash2`，可續跑 |
| 備份中匯入資料庫 / 驗證備份 | 可能替換或改寫進行中的資料 | 兩者都加 `activeJob` 守衛並明確報錯 |
| 可同時開兩個 App | 兩個實例同時寫同一個 index | `requestSingleInstanceLock`，第二個實例聚焦既有視窗 |
| 備份目標可以在來源資料夾內 | 遞迴複製、無限膨脹 | 備份前檢查 `isInside(source, target)` 直接擋下並提示 |
| 加入來源後背景掃描期間按備份會報「已有進行中的工作」 | 使用者以為壞掉 | 備份前先等背景掃描完成（`activeJob.done`） |
| 登記 3 萬多筆時主程序同步迴圈 | UI 可能短暫無回應 | 每 500 筆 `setImmediate` 讓出事件迴圈 |
| Live Photo 只有在備份後才合併 | 未備份時 MOV 會被多算一張 | 登記階段就 `linkLivePhotos`，pending 統計正確 |
| 影片磚塊一次建 300 個 `<video>` | 影片多的庫會卡 | 改 IntersectionObserver，進入視窗才載入首格 |
| 刪除後重複組殘留 | 重複頁出現只剩 1 張的組 | `removeDuplicateAssets` 刪除後清掉 `COUNT < 2` 的組 |
| 每次開 App 都全量驗證備份 | 大庫開機變慢 | `lastVerifyAt` 節流，每小時最多一次 |
| 篩選／排序／搜尋變更後多選殘留 | 批次操作可能動到看不見的項目 | 變更時一併清空選取 |

### 臨時來源與單次備份（2026-12-20 追加，schema v3）
- `sources.temporary`：標記不長期保留的來源（拖放加入、單次備份）。
- **單次備份**（來源頁「⏱ 單次備份」）：選資料夾 → 以臨時來源掃描登記 → 立刻備份 → 完成後詢問是否移除來源；移除只刪來源與其索引記錄，備份目標的檔案不動。
- 拖放資料夾進視窗預設為臨時來源（可在來源頁按「移除」）。
- 自動清理：App 啟動時，**路徑不存在且超過 7 天**的臨時來源會連同索引資料自動移除；路徑還在或剛掃描過的不會動。
- 臨時來源在來源列表會標示「臨時」，狀態與一般來源相同（未連接、停用等）。

### 危險區域（2026-12-20 追加）
設定頁 ›「危險區域」，三種破壞性操作，全部需要**輸入關鍵字**二次確認：

| 操作 | 影響 | 不會做的事 |
|---|---|---|
| **清除已備份檔案**（可選垃圾桶／永久刪除） | 把備份目標中「有 index 記錄、且在備份根目錄內」的檔案刪除／移到垃圾桶；記錄改回待備份；順手移除空目錄 | 不動來源端、不動備份根目錄內沒有記錄的檔案、不動根目錄本身 |
| **重置資料庫** | 清空 assets／duplicates／runs／sources；設定（備份目標、規則、語言）保留 | 不動備份目標裡的檔案 |
| **完整重置** | 直接刪除 index 檔重建，設定回到預設（`/Volumes/BACKUP/photo_backup`） | 不動備份目標裡的檔案 |

安全設計：共用同一份備份檔（dedupe）的多筆資產只刪一次；刪除前檢查路徑必須在備份根目錄內（`isInside`）；有工作進行中一律拒絕執行。

### 危險區域 UX 修正與單次備份改版（2026-12-20 第二輪）
- **按鈕看起來沒反應的真正原因**：索引是空的（0 筆已備份）→ `clearBackupFiles()` 直接 return，訊息只寫進「預設收起的記錄」。現在改成**跳出可見對話框**說明，並提供「立即從備份目標重建索引」。
- **破壞性操作前自動備份索引**：`clearBackup` 與 `resetDb`（含完整重置）執行前都會複製一份 `index.db.before-*-<timestamp>`，路徑寫進記錄，誤按也能救回。
- **單次備份改為獨立流程**：不再「加入來源 → 備份 → 刪除來源」。改成 `backup:oneshot`：選資料夾 → 掃描 → 用**隱藏來源**（`sources.hidden=1`，不出現在來源清單）登記 → 直接備份 → 完成。整個過程不動來源清單。
- schema v4：`sources.hidden`；`listSources()` 會過濾隱藏來源。

### 危險區域調整（2026-12-20 第三輪）
- **確認方式改為兩段式**（不再要求輸入文字）：第一段顯示影響範圍與「繼續」，第二段顯示「最後確認＋無法復原」與紅色執行鈕；第二段可按「上一步」退回。
- **完整重置＝真正清空**：先依「刪除方式」（垃圾桶／永久刪除）清掉備份目標中由本 App 備份的檔案，再刪除索引檔（含 -wal/-shm）與設定（備份目標回到預設）。
- 「清除已備份檔案」與「重置資料庫」的職責不變：前者只刪檔案並把記錄改回待備份；後者只清索引與來源，不動檔案。
