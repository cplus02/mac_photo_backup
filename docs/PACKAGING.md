# 打包與發佈（macOS）

本文件只涵蓋「怎麼打出 .app / DMG / ZIP」以及第一次使用要授權什麼。
功能與資料流規格見 `docs/SPEC.md`。

## 1. 打包指令

```bash
npm install          # 首次：安裝 electron、electron-builder、sharp
npm run dist         # 產出 DMG + ZIP（arm64）
npm run dist:dir     # 只產出 dist/mac-arm64/*.app，除錯用、快很多
```

- 打包器：electron-builder（devDependency）。
- 打包設定全部在 `package.json` 的 `build` 欄位，沒有額外 `electron-builder.yml`。
- 產物輸出目錄：`dist/`（`build.directories.output`）。

## 2. 產物位置

| 檔案 | 說明 |
| --- | --- |
| `dist/照片備份-<version>-arm64.dmg` | 安裝映像檔（拖進 Applications） |
| `dist/照片備份-<version>-arm64-mac.zip` | 壓縮檔（自動更新／散佈用） |
| `dist/mac-arm64/照片備份.app` | 未壓縮的 .app，可直接跑、可看 log |
| `dist/*.blockmap` | electron-builder 產生的差異更新索引 |

實測（v0.1.0 / arm64）：

```
照片備份-0.1.0-arm64.dmg        123 MB
照片備份-0.1.0-arm64-mac.zip    120 MB
dist/mac-arm64/照片備份.app     288 MB
app.asar                        322 KB
```

## 3. 打包設定重點（package.json → build）

```jsonc
{
  "asar": true,
  "asarUnpack": [                 // sharp 的原生二進位不能留在 asar 內，否則無法 dlopen
    "node_modules/@img/**",       // @img/sharp-darwin-arm64/*.node、@img/sharp-libvips-*/lib/*.dylib
    "node_modules/sharp/**"
  ],
  "mac": {
    "target": ["dmg", "zip"],
    "category": "public.app-category.photography",
    "identity": null,             // 本機開發不簽章，避免卡在找不到 Developer ID
    "hardenedRuntime": true,
    "gatekeeperAssess": false,
    "entitlements": "build/entitlements.mac.plist",
    "entitlementsInherit": "build/entitlements.mac.plist",
    "extendInfo": {
      "NSAppleEventsUsageDescription": "…（AppleScript 匯出 Photos 原圖，補 iCloud 缺圖）",
      "NSPhotoLibraryUsageDescription": "…（讀取 Photos 圖庫備份）"
    }
  },
  "files": [
    "electron/**/*", "src/**/*", "core/**/*", "package.json",
    "!test/**", "!mockup/**", "!poc/**", "!scripts/**", "!docs/**",
    "!graphify-out/**", "!build/**"
  ]
}
```

- `build/entitlements.mac.plist` 內含：
  - `com.apple.security.automation.apple-events`：用 osascript 驅動 Photos 匯出原圖（`core/applescript.js`）。
  - `com.apple.security.cs.allow-jit`、`com.apple.security.cs.allow-unsigned-executable-memory`：Electron/V8 JIT 需求。
  - `com.apple.security.cs.disable-library-validation`：讓未簽章的原生模組（sharp、node:sqlite）能被載入。
- `productName` 為「照片備份」，`CFBundleIdentifier` 為 `com.local.photo-backup`。
- **App 圖示**：electron-builder 會自動取 `build/icon.icns`（來源：使用者提供的 `PhotoBackup-icons.zip` → `AppIcon.icns`，另備 512px 的 `build/icon.png`）。
  換圖示只要覆蓋這兩個檔再 `npm run dist`；打包後會寫入 `Contents/Resources/icon.icns` 並在 Info.plist 設 `CFBundleIconFile=icon.icns`（已驗證與來源檔 md5 相同）。

## 4. 第一次使用要授權什麼

### ① 系統設定 › 隱私權與安全性 › 全磁碟存取（Full Disk Access）

讀 Photos 圖庫要直接開 `~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite`（見 `core/photos.js`），
這個位置被 macOS 的 TCC 保護，沒有全磁碟存取會「開得到資料夾、讀不到資料庫」。

1. 系統設定 › 隱私權與安全性 › 全磁碟存取
2. 按 `+`，選 `/Applications/照片備份.app`（或 `dist/mac-arm64/照片備份.app`）
3. 開啟開關，**完全結束 App 再重開**（權限不會熱套用）

### ② 系統設定 › 隱私權與安全性 › 自動化 › Photos

「下載 iCloud 缺圖」會用 AppleScript 叫 Photos 匯出原圖，第一次執行會跳
「照片備份 想要控制 Photos」，按「允許」。
若已按過「不要」，到「自動化」把 Photos 勾回來即可（需重新啟動 App）。
未授權時備份仍可執行，但缺圖（僅存在 iCloud 的原圖）會被跳過。

## 5. 未簽章 App 首次開啟

本機打包的 App 沒有 Developer ID 簽章，也沒有公證（notarization）。從 DMG 或 ZIP 解出來第一次開會顯示
「無法打開，因為 Apple 無法驗證…」。

- 正確做法：在 Finder 對 App **右鍵 › 打開**，再按「打開」。之後就不會再問。
- 指令做法（僅限自己打的包）：`xattr -dr com.apple.quarantine "/Applications/照片備份.app"`
- 不要用「系統設定 › 隱私權與安全性 › 仍要打開」反覆繞，直接右鍵打開最省事。

## 6. 已知限制

- `mac.identity: null`：完全跳過簽章，所以 `hardenedRuntime` 與 entitlements **實際上沒有被嵌入**。
  要真的套用 entitlements，得用 Developer ID 簽章（設 `identity` 並移除 `entitlements` 的跳過），
  或至少 `codesign --deep --force --sign - --entitlements build/entitlements.mac.plist` 做 ad-hoc 簽章。
- 目前只打 arm64（Apple Silicon）。要 Intel 版需在 `mac.target` 加 `x64` 或 `universal`，
  且 `node_modules/@img` 需具備 `sharp-darwin-x64`／`sharp-libvips-darwin-x64`（在 Intel 機器或加裝 `--cpu=x64` 安裝）。
- Gatekeeper／公證：未簽章產物只能在「右鍵打開」或解除隔離屬性後執行；對外發佈需 Apple Developer 帳號。
- `package.json` 沒有 `author` 欄位，electron-builder 每次會印一行警告（不影響產物）。
- 打包時 `@electron/rebuild` 會重跑一次原生依賴安裝；sharp 為 N-API（ABI 穩定），不需為 Electron 重編。
