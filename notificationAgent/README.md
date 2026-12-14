# Notification Agent

Ploinky applications can declare `AchillesIDE/notificationAgent` in their manifest's `enable` list. The agent stores notification events, read state, VAPID keys and browser subscriptions in its workspace-local SQLite database. The tool derives the application namespace from the authenticated calling agent. A different application has a separate inbox and web-push key even when it uses the same user identity.

## Integrating an application

- Use `notifications_operation` over the existing Ploinky agent client. Publish after a durable application event, with a stable event key, the recipient's verified `user:<id>`, plain-text title and message, and an application-relative link. A retry of the same key returns the existing event.
- Expose an application-local, authenticated `api/notifications` route for the browser. Derive the user ID from the session and forward only allowed browser operations. Keep publishing server-side. Supply a public application contact URL when registering a push subscription.
- Import `client.js` from the agent's public additional-server route. Mount the bell and panel with the application's own components and styles. Provide a same-origin service worker under the application's root for push. The shared `push-worker.js` shows a generic alert with a link back to the application. The authenticated inbox holds the actual content.
- Expose user-initiated activation and deactivation on each browser. A new subscription starts at the end of the inbox. Each active subscription has its own cursor and retry schedule. Provider acceptance and actual OS display are distinct. Read state belongs to the account within that application.
- Use the existing email integration for email recipients, including users who have yet to sign up.

Delivery reuses Bizanso's Web Push provider allowlist, encrypted payload format and VAPID signing. Requests are restricted to recognized push services and redirects are refused. Provider responses indicating expired devices remove only that device. A browser can receive one grouped alert for several unread events, with the full list available in the inbox. Bizanso's delivery hours and throttling remain its product policy.

Run `node --test notificationAgent/tests/notification.test.mjs` from AchillesIDE.
