# POC：本機讀取 Apple Photos 圖庫（iCloud Library）

日期：2026-12-20｜環境：本機 macOS 27.3 (arm64)
範圍：只讀本機圖庫資料庫與檔案，**不做 App 內登入、不觸發 iCloud 下載**。

## 執行

```bash
python3 poc/photos_poc.py            # 預設讀 ~/Pictures/Photos Library.photoslibrary
python3 poc/photos_poc.py --library <圖庫路徑> --out <report.json>
```

零相依（Python 標準庫），以 `mode=ro` 唯讀開啟 `database/Photos.sqlite`，不寫入圖庫。
結果寫入 `poc/output/report.json`（含本機檔名/路徑樣本，屬本機資料，勿對外散佈）。

## 實測結果（這台 Mac）

| 項目 | 結果 |
|---|---|
| 圖庫 DB | 37,347 資產（未刪除 37,341），照片 36,222、影片 1,119 |
| 日期範圍 | 2001-05-26 ～ 2026-12-20（依 ZDATECREATED） |
| 格式 | JPEG 20,539、HEIC 7,052、Adobe RAW 5,002、PNG 2,881、Sony ARW 732、MOV/MP4 1,118、WebP 6 |
| 原圖在本機 | **24,452（65.5%）**，合計約 82 GB |
| 原圖不在本機 | **12,889（34.5%）**，合計約 **331 GB** 待下載 |
| 各格式本機率 | HEIC 97%、JPEG 83%、Sony ARW 27%、Adobe RAW 6%、PNG 2%、**影片 0%** |
| 相機資訊（DB 直讀） | `ZEXTENDEDATTRIBUTES.ZCAMERAMAKE/MODEL` 涵蓋 32,444（86.9%），51 種機型；鏡頭 `ZLENSMODEL` 31,603。缺圖時也能分類到機種 |
| 原始檔名 | `ZADDITIONALASSETATTRIBUTES.ZORIGINALFILENAME` 全數有值（內部檔名是 UUID 檔名，備份要用這個還原） |
| Node 直讀 | 系統 Node 24 內建 `node:sqlite`（readOnly）查詢成功 → Electron 版路徑可行，正式打包時須驗證 Electron 內嵌 Node 版本是否含 `node:sqlite`，否則用 better-sqlite3 |

## Schema 筆記（正式版查詢依據）

- 資產表 `ZASSET`：`ZUUID, ZFILENAME（內部 UUID 檔名）, ZDIRECTORY, ZDATECREATED（CoreData 時間：2001-01-01 起秒數）, ZWIDTH/ZHEIGHT, ZKIND（0 照片/1 影片）, ZKINDSUBTYPE, ZUNIFORMTYPEIDENTIFIER, ZFAVORITE, ZISDETECTEDSCREENSHOT（3,352）, ZHIDDEN, ZTRASHEDSTATE`
- 原圖路徑：`originals/<ZDIRECTORY>/<ZFILENAME>`（影片的 ZDIRECTORY 是多層路徑，一樣適用）
- 附加表 `ZADDITIONALASSETATTRIBUTES`（`ZASSET` FK → `ZASSET.Z_PK`）：`ZORIGINALFILENAME, ZORIGINALFILESIZE`
- 擴充表 `ZEXTENDEDATTRIBUTES`（`ZEXTENDEDATTRIBUTES` 欄位 FK → 其 `Z_PK`）：`ZCAMERAMAKE, ZCAMERAMODEL, ZLENSMODEL`
- Live Photo 推測：`ZKINDSUBTYPE=10` 共 2,802 且 `ZPLAYBACKSTYLE=1`（待匯出樣本驗證）
- JPEG 原圖 EXIF 自讀實測成功（Make/Model/DateTimeOriginal），但正式版以 DB 欄位為主、EXIF 為備援

## 第二輪：AppleScript 匯出缺圖實測（2026-12-20，`download_missing_poc.py`）

以 UUID 指定缺圖單張匯出到 `poc/download_test/`，四種類型全部成功（匯出會同時把原圖下載回圖庫 `originals/`）：

| 類型 | 資產 | 大小 | 耗時 | 核對 |
|---|---|---|---|---|
| JPEG | IMG_0967.JPG | 203,964 B | 1.6s | size 合於 DB、SHA-256 與圖庫原圖一致 |
| Adobe RAW (DNG) | IMG_1100.DNG | 6,635,198 B | 1.5s | 同上 |
| HEIC | IMG_0004.HEIC | 751,944 B | 2.6s | 同上 |
| MP4 影片 | 52D75F6B…:ios_ORIGIN.mp4 | 20,061 B | 1.6s | 同上 |

用法見 `download_missing_poc.py`（`--uuid` 或 `--smallest-missing jpeg|heic|raw|video`）。
注意：單張耗時含 AppleScript 來回固定開銷，批次應改為一次匯出清單再測吞吐；331 GB 的總流量/時間仍是全量備份的主要限制。正式打包 App 首次控制 Photos 需使用者同意「自動化」授權。

## 結論與下一步

1. **唯讀清單＋分類可直讀，不必先綁 osxphotos**：日期、機種、原始檔名、尺寸、是否截圖、是否本機有原圖，全部拿得到。
2. **缺圖下載已驗證可行（單張）**：AppleScript `export {media item id "<UUID>"} using originals true` 可觸發 iCloud 下載並匯出真原圖（見第二輪實測）。未驗證的是批次規模（一次匯出清單的吞吐、331 GB 總耗時），Phase 2 先測「單次 AppleScript 匯出 N 張清單」的速度再定全量策略；不必綁 osxphotos sidecar。
3. 打包後的 App 讀圖庫需 macOS「全磁碟存取」授權（依負責程序判定），UI 需引導；本次以 Terminal 執行同樣受 TCC 管制範圍，Formal App 再驗證一次。
4. Schema 隨 macOS 大版可能變動：正式版查詢前先做欄位存在檢查，缺欄位時降級（只用有把握的欄位＋檔案 EXIF）。
