# 第三方元件與授權（Third-Party Notices）

本專案以 MIT 授權釋出（見 LICENSE）。以下為執行期與開發期使用的第三方元件。

## 執行期相依

| 元件 | 版本 | 授權 | 用途 |
|---|---|---|---|
| Electron | 45.x | MIT | 桌面應用框架（Chromium + Node.js） |
| sharp | 0.35.x | Apache-2.0 | 影像解碼、縮圖、pHash（N-API 預編譯） |
| Font Awesome Free | 7.x | 字型 SIL OFL 1.1／圖示 CC BY 4.0／程式碼 MIT | 介面圖示（`src/renderer/assets/fontawesome/`） |

## 開發期相依

| 元件 | 授權 | 用途 |
|---|---|---|
| electron-builder | MIT | 打包 DMG／ZIP |
| Playwright | Apache-2.0 | Electron 端對端測試 |

## 參考與致謝

- 介面版式、CSS 變數系統與 Electron 主程序／preload 白名單模式，參考自
  **apple_container_gui**（作者 cplus02，MIT License）：
  <https://github.com/cplus02/apple_container_gui>
- 圖示來源：Font Awesome Free（<https://fontawesome.com>），
  授權全文見 `src/renderer/assets/fontawesome/LICENSE.txt`。

## 商標

「Photos」「iCloud」「Apple」為 Apple Inc. 之商標。本專案僅透過 macOS 內建工具
（`Photos.sqlite` 唯讀、AppleScript、`sips`、`diskutil`）存取使用者自己的資料，
與 Apple Inc. 無任何關聯，也未受其背書。
