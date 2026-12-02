// C.T 서비스 워커: 앱으로 설치했을 때 인터넷이 없어도 열리게 한다.
// - 인터넷이 되면 항상 새 페이지를 받아 쓰고(받은 것은 저장해 둔다), 안 되거나 너무 느리면 저장해 둔 페이지를 보여준다.
//   그래서 코드를 고쳐 올리면 다음에 열 때 바로 반영된다.
// - 기록(localStorage)은 건드리지 않는다. 여기서 저장하는 것은 앱 파일(html, 아이콘 등)뿐이다.
// - 저장할 파일 목록이나 방식을 바꾸면 CACHE 이름의 숫자를 올린다(예전 저장본은 자동으로 지운다).

const CACHE = "ct-app-v1";
const APP_FILES = [
  "./",
  "./index.html",
  "./calendar.html",
  "./review.html",
  "./diary.html",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon-32.png",
];
const NETWORK_TIMEOUT = 4000; // 이보다 느리면 저장본을 먼저 보여준다

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ct-app-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // 이 앱의 파일만 다룬다 (다른 사이트, 단축어 주소 등은 그대로 둔다)
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  event.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const fromNetwork = fetch(req).then((res) => {
    if (res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  });
  try {
    return await Promise.race([
      fromNetwork,
      new Promise((_, reject) => setTimeout(() => reject(new Error("느림")), NETWORK_TIMEOUT)),
    ]);
  } catch (e) {
    // 주소 뒤의 ?date=… 같은 값은 무시하고 찾는다
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    if (req.mode === "navigate") {
      const home = await cache.match("./index.html");
      if (home) return home;
    }
    return fromNetwork; // 저장본도 없으면 끝까지 기다린다
  }
}
