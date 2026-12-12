// Clean-up: the app no longer uses an offline helper.
// Any phone that still has the old one installs this, which deletes saved copies and removes itself.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) { return Promise.all(ks.map(function (k) { return caches.delete(k); })); })
      .then(function () { return self.registration.unregister(); })
      .catch(function () {})
  );
});
