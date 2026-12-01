# 好友行事曆：部署教學

全程只用瀏覽器操作，Windows 電腦**不需要安裝任何程式**。第一次大約需要 30～40 分鐘。

> Google 和 Firebase 的網站介面常常改版，按鈕名稱可能跟這份教學不完全一樣。如果找不到某個按鈕，把畫面截圖給 Claude 看就好。

---

## 這個網頁能做什麼

| 功能 | 說明 |
|---|---|
| 📅 行事曆 | 月曆顯示你的 Google 行事曆，以及所有群組行事曆。新增、修改、刪除行程都會同步到 Google 和 iPhone |
| ✅ 待辦 | 可以是個人待辦，也可以是群組待辦（群組成員都看得到、都能打勾）。可以設期限，有期限的待辦會顯示在月曆上 |
| 👥 群組 | 每個成員在群組裡都有自己的「👥 群組（名字）」Google 行事曆。大家都看得到全部行程，但**只能新增、修改、刪除自己建立的**，別人的只能檢視（從 Google 日曆或 iPhone 也改不了） |
| 🕒 約時間 | 選一個群組和日期範圍，自動列出所有人都有空的時段，點一下就能直接排進群組行事曆 |

**隱私**：好友只看得到你的「忙碌時段」（例如 14:00–16:00 有事），看不到你行程的標題和內容。

---

## 步驟一：把網頁放上 GitHub Pages（免費網址）

1. 到 https://github.com 註冊帳號。下面用「**你的帳號**」代表你的 GitHub 帳號名稱。
2. 右上角 **＋** → **New repository**
   - Repository name：`friend-calendar`
   - 選 **Public**
   - 按 **Create repository**
3. 在新的 repository 頁面點 **uploading an existing file**，把解壓縮後 `friend-calendar` 資料夾**裡面的所有檔案**（包含 `icons` 資料夾）拖進去，再按 **Commit changes**。
4. 到 **Settings → Pages**：
   - Source 選 **Deploy from a branch**
   - Branch 選 **main**、資料夾選 **/ (root)**
   - 按 **Save**
5. 等 1～2 分鐘，你的網址會是：
   `https://你的帳號.github.io/friend-calendar/`

> 這時候打開網址會無法登入，這是正常的，因為下面的設定還沒做完。

---

## 步驟二：建立 Firebase 專案（存群組和待辦）

1. 到 https://console.firebase.google.com ，用你的 Google 帳號登入。
2. **建立專案**，名稱例如 `friend-calendar`。Google Analytics 可以關掉。
3. 進入專案後，點 **</>（網頁）** 圖示新增網頁應用程式，暱稱隨便取，**不要**勾 Firebase Hosting。
4. 畫面上會出現一段 `const firebaseConfig = { ... }`，**先把它複製起來**，步驟四會用到。
5. 左側選單 **Authentication（驗證）** → **開始使用** → **Sign-in method** → 點 **Google** → **啟用** → 儲存。
6. 一樣在 Authentication → **Settings（設定）** → **授權網域** → **新增網域**，輸入：`你的帳號.github.io`
7. 左側選單 **Firestore Database** → **建立資料庫**
   - 位置選 **asia-east1（台灣）**
   - 選**正式版模式（production mode）**
8. 建好後點上方的 **規則（Rules）** 分頁：
   - 把 `firestore.rules` 的內容整份貼上，取代原本的內容
   - 把裡面的 `your-email@gmail.com`、`friend1@gmail.com`… 換成**你和好友的 Gmail**（全部小寫）
   - 按 **發布**

---

## 步驟三：Google Cloud 設定（讓網頁可以讀寫 Google 行事曆）

Firebase 專案本身就是一個 Google Cloud 專案，所以不用另外建。

1. 到 https://console.cloud.google.com ，左上角選擇**剛才建立的 Firebase 專案**。
2. **啟用 Google Calendar API**：
   - 搜尋列輸入「Google Calendar API」
   - 點進去後按**啟用**
3. **設定 OAuth 同意畫面**（新版介面叫「Google Auth Platform」）：
   - 應用程式名稱：`好友行事曆`，使用者支援電子郵件選你自己
   - 使用者類型（目標對象）選 **外部（External）**
   - 發布狀態保持**測試中（Testing）**，不要按「發布應用程式」
   - 在 **測試使用者（Test users）** 加入你和每個好友的 Gmail
   - 在 **資料存取（Scopes）** 新增 `.../auth/calendar` 這個範圍。如果找不到，可以跳過，網頁登入時會自動要求。
4. **建立 OAuth 用戶端 ID**：
   - 到「憑證（Credentials）」或「用戶端（Clients）」→ **建立憑證** → **OAuth 用戶端 ID**
   - 應用程式類型選 **網頁應用程式**
   - **已授權的 JavaScript 來源**：新增 `https://你的帳號.github.io`
     （注意：**不要**加 `/friend-calendar`，最後面也不要加 `/`）
   - 按建立，複製 **用戶端 ID**（格式是 `xxxx.apps.googleusercontent.com`）

---

## 步驟四：填入設定，再上傳一次

1. 在 GitHub 的 repository 頁面點 `firebase-config.js` → 右上角**鉛筆圖示（Edit）**。
2. 填入兩個地方：
   - `firebaseConfig = { ... }`：換成步驟二第 4 步複製的內容
   - `GOOGLE_CLIENT_ID`：換成步驟三複製的用戶端 ID
3. 按 **Commit changes**，等 1～2 分鐘讓網頁更新。

---

## 步驟五：開始使用

### 第一次登入

打開 `https://你的帳號.github.io/friend-calendar/` → **用 Google 登入**。

- 會出現「**Google 尚未驗證這個應用程式**」：因為 App 在測試模式，這是正常的。點 **進階** → **前往 好友行事曆（不安全）**。
- 權限頁面要**勾選「查看、編輯、分享及永久刪除行事曆」**，否則無法使用。

### 在 iPhone 上加到主畫面

用 **Safari** 打開網址 → 下方**分享按鈕** → **加入主畫面**。之後從主畫面打開，就是全螢幕的 App 樣子。

### 在 iPhone 主畫面顯示行程（小工具）

網頁本身沒辦法做 iPhone 小工具，但可以用 iPhone 內建行事曆的小工具來顯示行程：

1. iPhone **設定** → **App** → **行事曆** → **行事曆帳號** → **加入帳號** → **Google**，登入同一個 Google 帳號，並打開「行事曆」開關。（舊版 iOS 的位置在 設定 → 行事曆 → 帳號）
2. 打開內建「行事曆」App → 下方 **行事曆**，確認 `👥 群組名稱` 這幾個群組行事曆有勾選。
3. 長按主畫面空白處 → 左上角 **編輯** → **加入小工具** → 選 **行事曆**，挑一個大小放上去。

這樣在網頁新增的行程，就會出現在主畫面的小工具上。

---

## 新增一位好友（每次都要做這 4 件事）

1. **Google Cloud** → OAuth 同意畫面 → **測試使用者** → 加入他的 Gmail
2. **Firebase** → Firestore → **規則** → 在名單裡加一行他的 Gmail → **發布**
3. 請好友打開網址，**登入一次**
4. 你在網頁的 **群組** 分頁，把他的 Gmail 加進群組

> 好友第一次登入後，群組行事曆會自動加到他的 Google 行事曆。如果他的 iPhone 已經登入 Google，就會自動出現。

---

## 使用時要知道的限制

- **大約每小時要點一下「繼續」**：Google 給網頁的授權每小時會過期一次。過期時畫面會跳出按鈕，點一下就好，不用重新輸入密碼。
- **「約時間」的資料來自好友上次打開網頁的時候**：每個人打開網頁時，會更新自己未來 60 天的忙碌時段。所以好友很久沒打開的話，結果可能不準，畫面上會顯示每個人的資料更新時間。
- **群組只有建立者（👑）能管理**：只有建立者能加人、移除成員或刪除群組。
- **新成員要等其他人打開網頁**：加入新成員後，每個舊成員要在下次打開網頁時，才會自動把自己的群組行事曆分享給新成員。在那之前，新成員會暫時看不到那個人的行程。
- **刪除群組**：群組待辦會立刻刪掉；每個人的群組行事曆會在他們下次打開網頁時自動刪除。
- **測試模式最多 100 位測試使用者**：10 人以內完全足夠。
- **待辦事項只存在這個網頁**：不會出現在 Google 或 iPhone 行事曆，但有期限的待辦會顯示在網頁的月曆上。

---

## 常見問題

| 狀況 | 解決方法 |
|---|---|
| 登入時出現 `redirect_uri_mismatch` 或 `origin_mismatch` | 步驟三第 4 步的「已授權的 JavaScript 來源」打錯了。必須是 `https://你的帳號.github.io`，不能有路徑，最後也不能有 `/` |
| 登入時出現「存取遭拒，僅限測試人員」 | 這個 Gmail 還沒加進 Google Cloud 的**測試使用者** |
| 登入後顯示「不在好友名單裡」 | 這個 Gmail 還沒加進 Firestore **規則**，或加了之後忘記按**發布** |
| 登入後顯示 `auth/unauthorized-domain` | 步驟二第 6 步的授權網域還沒加 |
| 行程讀不到，出現 `Google Calendar API has not been used` | 步驟三第 2 步的 API 還沒啟用 |
| 按了登入沒反應 | 瀏覽器擋了彈出視窗，請允許這個網站開啟彈出視窗 |
| 改了程式碼但沒有更新 | GitHub Pages 要等 1～2 分鐘。手機上可以把主畫面的圖示刪掉，再重新加入一次 |

---

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `index.html` | 網頁的畫面結構 |
| `style.css` | 外觀（支援手機、電腦、深色模式） |
| `app.js` | 主程式 |
| `slots.js` | 計算大家都有空的時段 |
| `firebase-config.js` | **唯一需要你自己填的檔案** |
| `firestore.rules` | 資料庫權限和好友名單，要貼到 Firebase |
| `manifest.webmanifest`、`sw.js`、`icons/` | 讓網頁可以加到主畫面 |
