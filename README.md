# 照片備份（macOS Photo Backup）

把 iCloud 相簿與各資料夾的照片，增量備份到外接碟，並依 **年份 / 日期 / 機種** 自動整理，
同時提供 SQLite 索引、瀏覽器（鍵盤操作）、重複照片偵測。

## 功能

- **來源**：Photos 圖庫（直讀 `Photos.sqlite`，缺圖用 AppleScript 觸發下載）、指定資料夾（可遞迴、可拖放、可單次備份）
- **備份**：雙軌並行（下載缺圖與複製同時進行）、快速跳過已備份、SHA-256 完全重複略過、同名加尾碼不覆蓋、可取消可續跑
- **分類**：可自訂路徑規則（14 種 EXIF/metadata 欄位拖拉組合，6 種範本）
- **重複偵測**：SHA-256（完全相同）＋ pHash DCT（畫面近似，LSH + union-find 分群），可並排比較、勾選保留
- **瀏覽**：樹狀側欄、虛擬捲動、三種檢視、縮圖快取、大圖檢視器（HEIC/RAW 預覽、影片播放、縮放、最愛、Finder）
- **移機**：資料庫匯出／匯入、從備份目標重建索引（含 EXIF 解析）
- **安全**：目標碟卷宗 UUID 核對、未連接不安裝到別處、刪除走垃圾桶、危險操作兩段式確認

## 開發

```bash
npm install
npm start        # 開發模式（Electron）
npm test         # 單元／整合測試（node:test）
npm run smoke    # Electron 端對端（Playwright；需要 ffmpeg 才能測影片首格）
npm run dist     # 打包 DMG / ZIP（arm64）
```

詳細規格見 [docs/SPEC.md](docs/SPEC.md)，打包與權限說明見 [docs/PACKAGING.md](docs/PACKAGING.md)。

## 系統需求

- macOS 13+、Apple Silicon（目前只產 arm64）
- 讀取 Photos 圖庫需「全磁碟存取」權限；iCloud 缺圖下載需「自動化 › Photos」授權
- App 未簽章，首次開啟請右鍵「打開」

## 授權

MIT，見 [LICENSE](LICENSE)。第三方元件與致謝見 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
