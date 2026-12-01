// 最簡單的 service worker：讓網頁可以「安裝」到主畫面。
// 不做快取，所以你更新程式後，大家重新打開就是新版。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
