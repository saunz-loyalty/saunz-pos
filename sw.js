/* App-shell cache only. Live business data is never cached; in cloud mode it comes from Supabase. */
const CACHE_NAME = 'saunz-pos-shell-v14';
const SHELL = [
  './', './index.html', './styles.css', './app.js', './config.js', './manifest.webmanifest', './icons/icon.svg',
  './src/pricing.js', './src/csv.js', './src/seed.js', './src/loyalty.js', './src/cloud.js', './src/card-batches.js', './src/reports.js',
  './data/menu-items.csv', './data/flavors.csv', './data/special-meals.csv'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then(hit => hit || caches.match('./index.html')))
  );
});
