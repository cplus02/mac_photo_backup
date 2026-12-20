# 第三方元件與授權

本專案以 MIT 釋出（見 LICENSE）。以下是執行期與開發期用到的第三方元件，以及它們的授權。

## 執行期

| 元件 | 授權 | 用途 |
|---|---|---|
| Electron 45 | MIT | 桌面應用框架（Chromium + Node.js） |
| Node.js 24（Electron 內建） | MIT | 執行環境，含內建 `node:sqlite` |
| sharp 0.35 | Apache-2.0 | 影像解碼、縮圖、pHash（N-API 預編譯） |
| libvips 8.18（sharp 內附） | LGPL-2.1-or-later | sharp 的影像處理函式庫，以動態連結方式隨 sharp 一同打包 |
| @img/sharp-darwin-arm64 | Apache-2.0 / LGPL-2.1-or-later | sharp 的預編譯二進位與 libvips dylib |
| Font Awesome Free 7 | 字型 SIL OFL 1.1、圖示 CC BY 4.0、程式碼 MIT | 介面圖示（`src/renderer/assets/fontawesome/`） |

libvips 為 LGPL：本專案未修改它，且以獨立動態函式庫形式隨 App 打包（`Contents/Resources/app.asar.unpacked/`），
可自行替換為其他版本；授權全文見 <https://www.libvips.org/>, <https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html>。
Font Awesome 授權全文見 `src/renderer/assets/fontawesome/LICENSE.txt`。

## 開發期

| 元件 | 授權 | 用途 |
|---|---|---|
| electron-builder 26 | MIT | 打包 DMG／ZIP |
| Playwright | Apache-2.0 | Electron 端對端測試 |

## 使用到的 macOS 系統工具

程式不內嵌這些工具，是在執行時呼叫系統既有指令：

- `Photos.sqlite`（唯讀開啟 Photos 圖庫資料庫）
- `osascript`（AppleScript 驅動 Photos 匯出原圖）
- `sips`（HEIC／RAW 轉 JPEG，用於縮圖與預覽）
- `diskutil`、`df`（讀取卷宗 UUID 與可用空間）

## 參考與致謝

- 介面版式、CSS 變數系統，以及 Electron 主程序／preload 白名單的做法，參考自
  **apple_container_gui**（作者 cplus02，MIT License）：<https://github.com/cplus02/apple_container_gui>

## 商標

「Photos」「iCloud」「Apple」「macOS」為 Apple Inc. 之商標。本專案僅透過 macOS 內建工具存取
使用者自己的資料，與 Apple Inc. 無任何關聯，也未受其背書。
