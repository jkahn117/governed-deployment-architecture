# Dashboard App

- Web UI shell for tenant app creation, deployment status, and build session views.
- Use Tailwind v4 and shadcn when implementation begins.
- Keep UI state separate from control-plane enforcement decisions.

## Live updates

- Do NOT poll the control plane with `setInterval`/timers for live status. Prefer
  the existing build-session Agent WebSocket (`useAgent`, subscribed in
  `build-session-view.tsx`) for real-time build progress.
- Derive dependent live views from that WebSocket signal. Example: the deployment
  card refreshes via a single, event-driven fetch when the build settles
  (`AppDetailLive` + `BuildSessionView`'s `onBuildSettled`), not on a timer.
- A one-shot fetch in response to a WebSocket event is fine; a recurring timer is
  not. If you think you need polling, add a push/WebSocket channel instead.
- Render viewer-local timestamps with the `LocalTime` component (the SSR runtime
  is UTC), never by formatting an ISO string directly in server-rendered markup.
