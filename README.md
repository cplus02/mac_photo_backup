# 照片備份

把 Photos 圖庫和散在各個資料夾的照片，增量備份到外接硬碟，依「年份 / 日期 / 機種」自動歸檔。
Mac 原生介面，瀏覽時可以只用鍵盤。

![照片瀏覽](docs/screenshots/browse.jpg)

## 它解決什麼問題

照片散在 iCloud 圖庫、舊硬碟、下載資料夾裡，而 iCloud 的「最佳化儲存」會把原圖留在雲端。
這支程式讀取 Photos 圖庫清單（唯讀），缺圖時透過 Photos 匯出原圖，再複製到你指定的外接硬碟，
並建立一份本機索引，之後可以瀏覽、找重複、換電腦時接回既有備份。

## 功能

**備份**

- 來源：Photos 圖庫、指定資料夾（可遞迴、可拖進視窗、可單次備份不留在清單）
- 下載與複製同時進行：缺圖用 AppleScript 匯出，完成的檔案立刻排進複製佇列
- 只跑「待備份」的檔案：已備份的靠 index 直接排除、不再重掃確認（要確認目標檔還在請按「驗證備份」）；SHA-256 相同時直接略過，同名不同內容加 (1) 不覆蓋
- 目標碟以卷宗 UUID 核對，外接碟沒接就擋下、不會改寫到別的位置；可等待並自動接上
- 可取消、可續跑；進度分成「備份」與「下載」兩條，附速度與剩餘時間

**分類**

- 預設 `2006/2006-12-25/SONY A7/IMG_0001.jpg`
- 規則可自訂：14 種欄位（年、月、日、日期、年月、製造商、機型、相機、鏡頭、城市、種類、來源、原檔名、副檔名）
  拖拉成任意段落，附 6 種範本
- 日期來源依序：Photos DB → EXIF → 檔名內嵌日期 → 檔案修改時間，並記錄是哪一種

**瀏覽**

- 樹狀側欄（年份 → 日期 → 機種，帶張數）、大網格／小網格／列表三種檢視、虛擬捲動
- 大圖檢視器：HEIC／RAW 自動轉預覽、影片原生播放、縮放、資訊欄、最愛、在 Finder 顯示
- 多選批次（最愛、標記重複、移到垃圾桶）、排序、日期區間、狀態與種類篩選

![大圖檢視](docs/screenshots/viewer.jpg)

**重複照片**

- 完全相同用 SHA-256，畫面近似用 pHash（DCT）＋ LSH 候選＋ union-find 分群
- 可並排比較後勾選「保留哪張」，其餘移到垃圾桶（來源端永不刪除）

![重複照片](docs/screenshots/duplicates.jpg)

**其他**

- 移機：匯出／匯入資料庫（自動改寫家目錄路徑）、從備份目標重建索引（會解析 EXIF）
- 驗證備份：目標檔被手動刪除時，會把記錄改回「未備份」
- 中／英介面切換、設定改了就存

## 安裝

需要 macOS 與 Apple Silicon。從 Releases 下載 DMG，把 App 拖進「應用程式」。
App 沒有簽章，第一次開啟要對它按右鍵 →「打開」。

從原始碼執行：

```bash
npm install
npm start
```

## 第一次使用

1. 設定頁選備份目標，建議 `/Volumes/<你的外接碟>/photo_backup`
2. 加來源：Photos 圖庫或資料夾（加入後會自動掃描，照片先列為「未備份」）
3. 按「開始備份」

需要授權兩件事：

- **全磁碟存取**：讀 Photos 圖庫的 `Photos.sqlite`（系統設定 → 隱私權與安全性 → 全磁碟存取）
- **自動化 › Photos**：第一次下載 iCloud 缺圖時會跳詢問

## 鍵盤

| 位置 | 按鍵 | 動作 |
|---|---|---|
| 網格 | `↑↓←→` | 移動選取 |
| 網格 | `Space` / `Enter` | 開大圖（雙擊也可以） |
| 網格 | `1` `2` `3` / `V` | 列表／小網格／大網格／循環 |
| 網格 | `⌘F` | 搜尋 |
| 側欄 | `↑↓`、`→`、`←`、`Esc` | 移動並篩選、展開、收合、回網格 |
| 檢視器 | `Space` / `Esc` | 關閉 |
| 檢視器 | `→↓ ←↑`、`PgUp PgDn`、`Home End` | 切換照片 |
| 檢視器 | `0` `1` `+` `-` | 符合視窗／實際大小／放大／縮小 |
| 檢視器 | `I`、`F`、`D` | 資訊欄、最愛、標記重複候選 |

![備份來源](docs/screenshots/sources.jpg)

![備份目標與選項](docs/screenshots/settings.jpg)

## 專案結構

```
core/      純 Node 邏輯，可獨立測試（EXIF、規則、索引、備份、重複偵測、驗證）
electron/  主程序與 preload（contextIsolation + IPC 白名單）
src/       renderer（原生 JS，無框架）
test/      node:test 單元／整合測試
scripts/   Playwright Electron 端對端與截圖腳本
docs/      README 用的截圖
```

## 開發

```bash
npm test         # 單元／整合（node:test）
npm run smoke    # 端對端（Playwright；測影片首格需要 ffmpeg）
npm run dist     # 打包 DMG / ZIP（arm64）
```

![備份記錄](docs/screenshots/runs.jpg)

## 已知限制

- 只產 arm64 版本，未簽章（首次需右鍵開啟），對外發佈需 Developer ID 與公證
- iCloud 缺圖是全量下載，1 萬多張大約要數小時；單張匯出實測約 1.5–2.6 秒
- HEIC／RAW 縮圖與預覽走 macOS `sips`，比一般 JPEG 慢；影片無法計算 pHash（只參與 SHA-256 重複比對）
- Photos 圖庫的 UUID 每台機器不同，換電腦後需重新加入 Photos 來源（既有備份會用目標路徑比對接回）
- 「目標路徑＋大小相同即視為已備份」是速度取向，若懷疑內容不同請先跑「重建索引（含 SHA-256）」

![總覽](docs/screenshots/overview.jpg)

## 授權

MIT，見 [LICENSE](LICENSE)。第三方元件與致謝見 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

「Photos」「iCloud」「Apple」為 Apple Inc. 商標；本專案與 Apple 無關，也未受其背書。
