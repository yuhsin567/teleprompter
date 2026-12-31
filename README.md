# FlowPrompt

[English](#english) | [繁體中文](#繁體中文)

## English

FlowPrompt is a browser-based teleprompter for preparing and presenting scripts. It supports voice-follow scrolling, manual and automatic scrolling, script organization, and paired remote and mirror-display views.

### Features

- Create, edit, duplicate, delete, import, and export scripts. Scripts and settings are saved in the current browser using local storage.
- Import `.txt`, `.md`, `.markdown`, and `.json` files. Export the current script as `.txt` or export all scripts as a `.json` backup.
- Add chapter bookmarks with `## Heading` and non-spoken cues in square or full-width brackets, such as `[Pause]` or `【Smile】`.
- Present with voice-follow, automatic, or manual scrolling. Adjust text layout, mirror orientation, reading guide, theme, pace, and follow sensitivity.
- Choose browser speech recognition or Deepgram speech recognition. Deepgram requires your own API key. Recognition languages include Traditional Chinese (Taiwan), Simplified Chinese (Mandarin), and English (US).
- Pair a phone remote or a mirror display with the presenter using a room code. Share an individual script by QR code or link.

### Requirements

- Node.js and npm.
- A modern browser. Microphone access is needed for voice-follow mode; browser speech recognition support depends on the browser. Deepgram mode needs an API key and an internet connection.

### Run locally

```sh
npm install
npm run dev
```

Vite prints the local development URL in the terminal.

### Available scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the Vite development server. |
| `npm run build` | Run the TypeScript build and create a production bundle with Vite. |
| `npm run preview` | Preview the production bundle locally. |
| `npm test` | Run the Vitest test suite once. |

## 繁體中文

FlowPrompt 是在瀏覽器中使用的提詞機，可用來準備與呈現講稿，支援語音跟隨、自動與手動捲動、講稿管理，以及配對遙控器與鏡像副螢幕。

### 功能

- 新增、編輯、複製、刪除、匯入與匯出講稿。講稿和設定會儲存在目前瀏覽器的本機儲存空間。
- 可匯入 `.txt`、`.md`、`.markdown` 與 `.json`；可將目前講稿匯出為 `.txt`，或將所有講稿匯出為 `.json` 備份。
- 使用 `## 標題` 加入章節書籤，並以方括號或全形括號加入不參與語音比對的提示，例如 `[停頓]` 或 `【微笑】`。
- 提詞時可選擇語音跟隨、自動捲動或手動捲動。可調整文字版面、鏡像方向、閱讀輔助線、主題、速度與跟隨靈敏度。
- 語音辨識可選瀏覽器原生引擎或 Deepgram；使用 Deepgram 需自備 API Key。辨識語言包含繁體中文（台灣）、簡體中文（普通話）與美式英文。
- 使用房間代碼配對手機遙控器或鏡像副螢幕，也可透過 QR Code 或連結分享單篇講稿。

### 環境需求

- Node.js 與 npm。
- 現代瀏覽器。語音跟隨需要麥克風權限；瀏覽器原生語音辨識是否可用取決於瀏覽器。Deepgram 模式需要 API Key 與網際網路連線。

### 本機執行

```sh
npm install
npm run dev
```

Vite 會在終端機顯示本機開發網址。

### 可用指令

| 指令 | 用途 |
| --- | --- |
| `npm run dev` | 啟動 Vite 開發伺服器。 |
| `npm run build` | 執行 TypeScript 建置並由 Vite 產生正式版 bundle。 |
| `npm run preview` | 在本機預覽正式版 bundle。 |
| `npm test` | 執行一次 Vitest 測試套件。 |
