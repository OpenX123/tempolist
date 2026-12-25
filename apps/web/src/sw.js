// 只缓存离线启动所需的页面和脚本。接口、授权和管理后台一律直连，任务数据不经过这里。
const CACHE = 'app-' + '__VERSION__'
const FILES = [/* __FILES__ */]

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })))))
})
// 不抢占正在使用的旧页面。所有旧标签页关闭后新版本才接管并清掉旧缓存。
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('app-') && k !== CACHE).map((k) => caches.delete(k)))))
})
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin) return
  if (url.pathname.startsWith('/assets/')) {
    // 服务器带 Vary: Origin，而 crossorigin 脚本会发 Origin，不忽略就永远命中不了缓存
    e.respondWith(caches.match(e.request, { ignoreVary: true }).then((hit) => hit ?? fetch(e.request)))
  } else if (e.request.mode === 'navigate' && !/^\/(admin|api|mcp|oauth|\.well-known)(\/|$)/.test(url.pathname)) {
    // 在线时用最新页面。断网、服务器故障或三秒没响应时用本机缓存。
    const cached = () => caches.match('/')
    e.respondWith(
      fetch(e.request, { signal: AbortSignal.timeout(3000) })
        .then(async (r) => (r.status >= 500 ? ((await cached()) ?? r) : r), async (err) => (await cached()) ?? Promise.reject(err)),
    )
  }
})
