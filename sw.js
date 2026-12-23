/* RinggenGO! Service Worker: macht die App installierbar und zeigt Push-Meldungen.
   Strategie: Seite immer frisch vom Netz (network-first), Bilder/Symbole aus dem Cache. */
var CACHE = "ringgengo-1.0.4";
var CORE = ["/", "/assets/supabase.js", "/manifest.webmanifest", "/assets/icon-192.png", "/assets/icon-512.png", "/assets/apple-touch-icon.png", "/assets/training/bad-01.jpg", "/assets/training/bad-02.jpg", "/assets/training/bad-03.jpg", "/assets/training/bad-04.jpg", "/assets/training/bad-05.jpg", "/assets/training/bad-06.jpg", "/assets/training/bad-07.jpg", "/assets/training/bad-08.jpg", "/assets/training/bad-09.jpg", "/assets/training/bad-10.jpg", "/assets/training/bad-11.jpg", "/assets/training/bad-12.jpg", "/assets/training/bad-13.jpg", "/assets/training/bad-14.jpg", "/assets/training/bad-15.jpg", "/assets/training/good-01.jpg", "/assets/training/good-02.jpg", "/assets/training/good-03.jpg", "/assets/training/good-04.jpg", "/assets/training/good-05.jpg", "/assets/training/good-06.jpg", "/assets/training/good-07.jpg", "/assets/training/good-08.jpg", "/assets/training/good-09.jpg", "/assets/training/good-10.jpg", "/assets/training/good-11.jpg", "/assets/training/good-12.jpg", "/assets/training/good-13.jpg", "/assets/training/good-14.jpg", "/assets/training/good-15.jpg"];

self.addEventListener("install", function (event) {
  event.waitUntil(caches.open(CACHE).then(function (cache) { return cache.addAll(CORE); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) {
    /* Beitrags-Bilder aus dem Supabase-Speicher: aus dem Zwischenspeicher
       zeigen und im Hintergrund erneuern (wie bei eigenen Dateien) - so
       sind sie ab dem zweiten Start sofort da und haengen nicht am Netz. */
    if (url.pathname.indexOf("/storage/v1/object/public/post-images/") === 0) {
      event.respondWith(caches.match(req).then(function (hit) {
        var net = fetch(req).then(function (res) {
          if (res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (cache) { cache.put(req, copy); }); }
          return res;
        }).catch(function () { return hit; });
        return hit || net;
      }));
    }
    return;
  }
  if (req.mode === "navigate" || url.pathname === "/" || url.pathname.endsWith("index.html")) {
    event.respondWith(fetch(req).then(function (res) {
      var copy = res.clone();
      caches.open(CACHE).then(function (cache) { cache.put("/", copy); });
      return res;
    }).catch(function () { return caches.match("/"); }));
    return;
  }
  event.respondWith(caches.match(req).then(function (hit) {
    var net = fetch(req).then(function (res) {
      if (res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (cache) { cache.put(req, copy); }); }
      return res;
    }).catch(function () { return hit; });
    return hit || net;
  }));
});

/* Rote Zahl am App-Symbol: Der Service Worker zählt Push-Meldungen in einer
   kleinen IndexedDB mit und setzt die Zahl; die geöffnete App korrigiert sie
   auf den echten Ungelesen-Stand und löscht sie beim Lesen. */
function badgeCountDb() {
  return new Promise(function (resolve) {
    var req = indexedDB.open("ringgengo-badge", 1);
    req.onupgradeneeded = function () { req.result.createObjectStore("kv"); };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { resolve(null); };
  });
}
function badgeBump() {
  if (!("setAppBadge" in self.navigator)) return Promise.resolve();
  /* Zahl sofort setzen, sobald der Zählerstand da ist; IndexedDB mit
     Zeitlimit, sonst einfach 1 (die App korrigiert beim Öffnen exakt). */
  var counted = badgeCountDb().then(function (db) {
    if (!db) return null;
    return new Promise(function (resolve) {
      var tx = db.transaction("kv", "readwrite");
      var store = tx.objectStore("kv");
      var get = store.get("count");
      get.onsuccess = function () {
        var next = (get.result || 0) + 1;
        store.put(next, "count");
        tx.oncomplete = function () { resolve(next); };
        tx.onerror = function () { resolve(null); };
      };
      get.onerror = function () { resolve(null); };
    });
  }).catch(function () { return null; });
  var timeout = new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 800); });
  return Promise.race([counted, timeout]).then(function (n) {
    return self.navigator.setAppBadge(n && n > 0 ? n : 1);
  }).catch(function () {});
}
function badgeReset() {
  if (!("clearAppBadge" in self.navigator)) return;
  self.navigator.clearAppBadge().catch(function () {});
  badgeCountDb().then(function (db) {
    if (!db) return;
    var tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(0, "count");
  }).catch(function () {});
}

/* Push-Meldung anzeigen */
self.addEventListener("push", function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : "" }; }
  var title = data.title || "RinggenGO!";
  var options = {
    body: data.body || "Es gibt etwas Neues.",
    icon: "/assets/icon-192.png",
    badge: "/assets/icon-192.png",
    tag: data.tag || "ringgengo",
    data: { url: data.url || "/" }
  };
  event.waitUntil(Promise.all([self.registration.showNotification(title, options), badgeBump()]));
});

/* Tipp auf die Meldung öffnet RinggenGO! */
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  badgeReset();
  var target = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].url.indexOf(self.location.origin) === 0 && "focus" in list[i]) return list[i].focus();
    }
    if (clients.openWindow) return clients.openWindow(target);
  }));
});

// Chat-Umbau v19: Namen neben Blasen, Bild-Anhang, Stumm-Glocke
