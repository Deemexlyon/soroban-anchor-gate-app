/* global self, clients */
// Service worker for background escrow resolution notifications (Issue 151).
// Registered lazily by apps/web/src/lib/notifications.ts after explicit opt-in.

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const title = typeof payload.title === "string" ? payload.title : "Escrow update";
  const options = {
    body: typeof payload.body === "string" ? payload.body : "Your escrow status changed.",
    tag: typeof payload.tag === "string" ? payload.tag : undefined,
    data: payload.data && typeof payload.data === "object" ? payload.data : {},
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/";
  event.waitUntil(clients.openWindow(target));
});
