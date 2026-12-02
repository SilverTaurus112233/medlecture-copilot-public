# MedLecture Copilot — 醫學會同步轉寫翻譯與雙機協同筆記系統

專為台灣臨床醫師與研究人員打造的跨平台 PWA 網頁應用（完美適配 **iPad Pro + iPhone** 及 **Mac + iPhone** 雙機組合），預設內建 **腎臟內科 / 透析醫學 (`nephrology`)** 與多科別醫學詞庫。**僅需單一免費 Google Gemini API Key（免付費醫療專用 STT）**，即可實現：

- **中英雙向原音聽寫與台灣醫界慣用繁中翻譯**：支援外賓全英演講、台灣座長中文／中英夾雜演講及 Q&A 同場自動切換，強制保留藥名、基因、臨床試驗代號與統計指標（`eGFR`、`UACR`、`OS`、`PFS`、`HR`、`95% CI` 等）原文，絕不硬翻成陸譯。
- **iPad × iPhone 雙機掃碼即時同步**：iPad 放桌上穩定收音並搭配巧控鍵盤或 Apple Pencil 隨手寫（自動鎖定開始下筆秒數）；iPhone 掃描 QR Code 後作為隨身相機，一鍵拍攝大師投影片秒級嵌入 iPad 時間軸，並由 Gemini Vision 自動讀取圖表數據反向擴充即時辨識詞庫。手機端側邊抽屜亦針對 iPhone 安全區與動態島最佳化，支援一鍵返回時間軸。
- **點擊時間軸單句回放原音**：隨時重聽關鍵統計數字，不中斷現場進行中的收音。
- **會後一鍵晨會結構化總結與多格式匯出**：支援匯出 **Markdown (`.md`)**、內嵌投影片圖片的 **Word (`.doc`)**、列印級 **PDF**，以及自動合併整場分段錄音的 **AAC MP4 錄音檔 (`.mp4`)**。
- **完整場次管理與免費雲端永久同步**：支援演講場次**重新命名**、**單筆刪除**、**一鍵清除空白場次**；搭配 GitHub 私有分支（`session-data`）自動雲端備份，即使在 Render Free 方案休眠重啟或改版部署後，所有歷史演講與投影片皆自動還原且跨裝置同步。

---

## 一鍵部署至 Render.com（取得 iPad + iPhone 專用 `https://` 網址）

1. 登入 [Render.com](https://render.com)（可使用 GitHub 帳號登入）。
2. 點擊右上角 **New +** → **Blueprint**（或 **Web Service**，支援免費 `$0/month` Docker 或 Node 方案），選擇本 GitHub 倉庫 `medlecture-copilot`。
3. 在 **Environment Variables** 新增：
   - `GEMINI_API_KEY` = 您在 [Google AI Studio](https://aistudio.google.com/apikey) 申請的金鑰
   - `GITHUB_SYNC_TOKEN`（選填，強烈推薦）= GitHub Fine-grained PAT（只需授予本倉庫 `Contents: Read and write` 權限），設定後會自動將歷史演講場次與投影片同步至獨立的 `session-data` 分支（不會觸發 Render 重建）。
4. 點擊 **Deploy**，約 1~2 分鐘即可取得專屬 `https://medlecture-xxxx.onrender.com` 網址。
5. 在 iPad 與 iPhone 的 Safari 開啟該網址（可點「分享 → 加入主畫面」全螢幕使用），在 iPad 點擊「雙機同步」並用 iPhone 掃描 QR Code 即可連動。

---

## 本機電腦啟動（Mac / Windows / Linux）

需安裝 Node.js 20+：

```bash
npm install
cp .env.example .env
# 編輯 .env 填入 GEMINI_API_KEY（亦可留空，改於網頁右上角設定填入）
# 若需啟用雲端永久同步，可一併填入 GITHUB_SYNC_TOKEN
node server/index.js
```

執行自動化測試：

```bash
npm test
```
