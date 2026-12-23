// Guarda o app no celular para abrir rapido e funcionar sem internet.
const CACHE = "ofertas-v21";
const ARQS = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png", "fredoka.woff2", "nunito.woff2"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ARQS))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// Rede primeiro (pega atualizacoes), cache se estiver offline.
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then(r => { const c = r.clone(); caches.open(CACHE).then(k => k.put(e.request, c)); return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match("./")))
  );
});
// Aviso na hora de postar: tocar nele abre a oferta pronta para enviar.
self.addEventListener("push", e => {
  let m = {}; try { m = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(m.titulo || "Oferta pronta para enviar", {
    body: m.corpo || "Toque para abrir.", icon: "icon-192.png", image: m.imagem || undefined,
    tag: "oferta", renotify: true, vibrate: [120, 60, 120], data: { ids: m.ids || [] },
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const ids = e.notification.data?.ids || [];
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async l => {
    if (l.length) {
      try { const c = await l[0].focus(); c.postMessage({ ofertas: ids }); return; } catch (x) {}
    }
    return self.clients.openWindow("./?oferta=" + encodeURIComponent(ids.join(",")));
  }));
});
