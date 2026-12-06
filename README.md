# MedLecture Copilot — 醫學會同步轉寫翻譯與雙機協同筆記系統

專為台灣臨床醫師與研究人員打造的跨平台 PWA 網頁應用（完美適配 **iPad Pro + iPhone** 及 **Mac + iPhone** 雙機組合），採用 **臨床期刊風（Clinical Journal）** 排版與統一線條 SVG 圖示，預設內建 **腎臟內科 / 透析醫學 (`nephrology`)** 與多科別醫學詞庫。**僅需單一免費 Google Gemini API Key（免付費醫療專用 STT）**，即可實現：

### 核心功能亮點
- **臨床期刊風雙主題介面與 iOS / iPadOS PWA 最佳化**：預設溫潤象牙紙感＋深墨綠亮色主題，並提供低眩光深墨炭綠「暗色禮堂護眼模式」一鍵切換；針對 iPhone 動態島／狀態列安全區、鎖定視窗防滾動位移、時間軸卡片鎖定僅上下捲動（防誤觸左右滑動）、側邊抽屜一鍵返回時間軸與獨立 PWA「重新整理」鍵深度調校，且重整後會記住您目前的「筆記台／隨身拍」檢視模式。
- **中英雙向原音聽寫與台灣醫界慣用繁中翻譯**：支援外賓全英演講、台灣座長中文／中英夾雜演講及 Q&A 同場自動切換（適配最新 **Gemini 3.5 Flash-Lite / Gemini 4 Hydrogen** 多模態 API，並針對 iPadOS 多麥克風陣列最佳化收音）；強制保留藥名、基因、臨床試驗代號與統計指標（`eGFR`、`UACR`、`OS`、`PFS`、`HR`、`95% CI` 等）原文，絕不硬翻成陸譯。
- **卡片內即時編修、行內筆記與批次重譯**：
  - 每張逐字稿卡片皆支援**點擊秒數回放原音**、**星號重點／待查標記**、**卡片內直接展開新增行內筆記**、**直接編輯修正中英文文字**、**單張重試轉譯**與**刪除卡片**，互動過程一律停留在原閱讀位置不跳頁。
  - 每張投影片卡片同樣支援**重新解析翻譯**；時間軸上方提供一鍵「**全部重譯**」按鈕，可自動優先批次重試失敗段落與未完成投影片（支援顯示進度與隨時中止）。
- **iPad × iPhone 雙機掃碼即時同步與無縫接手收音**：任一裝置收音、另一裝置同步檢視全文與撰寫筆記，並以 `deviceId` 自動去重避免重整殘留重複裝置；當另一台裝置正在收音時，本機收音按鈕會顯示「**接手收音**」，點擊防呆確認後即可從當前時間軸無縫接續錄音並自動暫停原裝置收音。iPhone 切至「隨身拍」可單手拍攝大師投影片秒級嵌入時間軸，由 Gemini Vision 自動讀取圖表數據反向擴充即時辨識詞庫。
- **會後結構化晨會總結、多格式匯出與錄音雲端永久備份**：
  - 支援匯出 **Markdown (`.md`)**、內嵌投影片圖片的 **Word (`.doc`)**、列印級 **PDF**，以及自動合併整場分段錄音的 **AAC MP4 錄音檔 (`.mp4`)**。
  - **錄音雲端自動備份、跨裝置重啟還原＋本機救援三保險**：停止收音後自動將整場壓縮為單一精巧 `.mp4`（48 kbps，約 22 MB／小時）備份至 `session-data` 分支（預設上限 **500 MB**，超過自動從最舊場次淘汰舊音檔並壓扁分支歷史以真正釋放空間，文字與投影片永久保留）；**即使 Render 重啟清空暫存碟，另一台裝置（如 iPad）點擊「重新轉譯／全部重譯」或「點秒數回放原音」時，伺服器亦會自動從雲端 `.mp4` 精準切出該段 `.wav` 還原**；若重啟前尚未備份上雲，點擊匯出時也會自動從錄音裝置本機 **IndexedDB** 撈回原音合併補備份。
- **完整場次管理與防呆保護**：支援場次**重新命名**、**單筆刪除**、**清空本場**與**一鍵清除空白場次**；所有破壞性操作（清空本場、清除空白場次、刪除場次／卡片／投影片／筆記）皆統一配備站內防呆確認彈窗，杜絕誤觸。

---

## 一鍵部署至 Render.com（取得 iPad + iPhone 專用 `https://` 網址）

1. 將本專案 Fork（或匯入）到您自己的**私人（Private）GitHub 倉庫**（強烈建議設為私人，以免演講紀錄外流）。
2. 登入 [Render.com](https://render.com)（可使用 GitHub 帳號登入），點擊右上角 **New +** → **Web Service**（建議選擇 **Docker** Runtime，內建 `ffmpeg` 支援 `.mp4` 轉檔，適用免費 `$0/month` 方案），連結您的私人 GitHub 倉庫。
3. 在 **Environment Variables** 新增：
   - `GEMINI_API_KEY` = 您在 [Google AI Studio](https://aistudio.google.dev/apikey) 申請的金鑰
   - `GITHUB_SYNC_TOKEN`（選填，強烈推薦）= GitHub Fine-grained PAT（僅需授予該私人倉庫 `Contents: Read and write` 權限）
   - `GITHUB_SYNC_REPO`（使用公開版 Fork 時必填）= `您的帳號/您的私人倉庫名稱`（例如 `yourname/medlecture-copilot`）；設定後會自動將歷史場次、投影片與壓縮 `.mp4` 錄音備份至獨立的 `session-data` 分支（不會觸發 Render 重建）。
4. 點擊 **Deploy**，約 1～2 分鐘即可取得專屬 `https://medlecture-xxxx.onrender.com` 網址。
5. 在 iPad 與 iPhone 的 Safari 開啟該網址並「分享 → 加入主畫面」全螢幕使用，點擊「雙機同步」掃碼即可連動。

---

## 本機電腦啟動（Mac / Windows / Linux）

需安裝 Node.js 20+（若需匯出 `.mp4` 建議安裝 `ffmpeg`）：

```bash
npm install
cp .env.example .env
# 編輯 .env 填入 GEMINI_API_KEY（亦可留空，改於網頁右上角設定填入）
# 若需啟用雲端永久同步，可一併填入 GITHUB_SYNC_TOKEN 與 GITHUB_SYNC_REPO
node server/index.js
```

執行自動化測試：

```bash
npm test
```
