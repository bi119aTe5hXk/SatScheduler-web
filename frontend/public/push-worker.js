self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('SatScheduler · Receiver alert', {
    body: event.data?.text() || 'Check your station.',
    tag: 'satscheduler-receiver-alert',
  }))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow('/receptions'))
})
