# AstroTune Cloudflare API

#Cloudflare deployment trigger.

This is the separate Cloudflare Worker backend. Keep the existing
`astrotune-web` Worker as the static website; do not replace it.

## Implemented in this branch (not yet tested on Cloudflare)

- `GET /healthz` and `GET /api/time`
- `GET /api/parties` returns the summary fields used by the current UI.
- `POST /api/parties` creates a six-character party and joins the creator.
- `POST /api/parties/{code}/join` joins a party, including same-device
  rejoin with token rotation.
- `GET /api/parties/{code}` returns a snapshot only with a valid bearer token.
- `GET /api/parties/{code}/preview` returns the public member preview.
- `POST /api/parties/{code}/leave` removes the authenticated member.
- `GET /ws/parties/{code}` upgrades an authenticated connection using the
  original `bitchord.v1` subprotocol and the `bitchord.token.<token>` browser
  subprotocol (or a bearer token for app clients).
- WebSocket welcome, ping/pong, state sync, queue sync, chat, playback controls,
  queue operations, host-only playback policy, member broadcasts, and a
  five-second playback-state heartbeat have initial implementations.
- Party state and the public directory are stored in SQLite-backed Durable
  Objects. Member tokens and device IDs are excluded from public responses.
- Party creation is limited to two requests per IP per minute.

## Still incomplete — do not deploy as production

This is **not yet a complete or verified replacement for the Render backend**.
The following remain:

- TypeScript/Wrangler validation and live WebSocket integration tests.
- Exact parity for every original queue edge case, autoplay deduplication,
  rate budgets, and activity-frame details.
- The original 45-second disconnect grace period, empty-party expiry, and
  maximum party age cleanup.
- Presence counters and the live badge endpoint.
- Firebase Realtime Database persistence and server-side credential setup.
- End-to-end verification that the existing web and app clients work against
  this API without frontend changes.

Keep Firebase Realtime Database rules closed until server-side Firebase access
has been implemented and tested. Never commit a service-account JSON file or
put its contents in frontend code.

## Cloudflare configuration

The Wrangler configuration declares SQLite-backed Durable Object classes.
The `PartyRoom` object owns each party's state and WebSockets;
`PartyDirectory` owns active-party summaries and create-rate-limit counters.

Before deployment, install the Worker dependencies and run a TypeScript check
or Wrangler dry run. Deploy only after the remaining protocol work and tests
are complete.

## Original backend contract

The migration target is the Go service in `../backend`. Preserve its JSON
field names, status codes, token secrecy, WebSocket subprotocol behavior,
queue rules, and playback clock semantics. See `../backend/README.md`.
