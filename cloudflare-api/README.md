# AstroTune Cloudflare API

This is the separate Cloudflare Worker backend. Keep the existing
`astrotune-web` Worker as the static website; do not replace it.

## Implemented in this branch

- `GET /healthz` and `GET /api/time`
- `GET /api/parties` returns the exact summary fields used by the current
  `parties.html` and `invite.html` pages.
- `POST /api/parties` creates a six-character party and joins the creator.
- `POST /api/parties/{code}/join` joins a party, including same-device
  rejoin with token rotation.
- `GET /api/parties/{code}` returns a snapshot only with a valid bearer token.
- `GET /api/parties/{code}/preview` returns the public member preview.
- `POST /api/parties/{code}/leave` removes the authenticated member.
- Party state and the public directory are stored in SQLite-backed Durable
  Objects. Member tokens and device IDs are excluded from public responses.
- Party creation is limited to two requests per IP per minute.

## Still not implemented

This is **not yet a complete replacement for the Render backend**. The
following remain to be ported and tested:

- WebSocket connections and the original `bitchord.v1` protocol
- Playback controls, server-clock synchronization, queue updates, and host controls
- Disconnect grace periods, expiry sweeps, and full party lifecycle behavior
- Presence counters and the live badge endpoint
- Firebase Realtime Database persistence

Do not deploy this branch as the production backend yet. Do not change the
Firebase Realtime Database rules; keep them closed until server-side Firebase
access has been implemented and tested. Never commit a service-account JSON
file or put its contents in frontend code.

## Cloudflare configuration

The Wrangler configuration declares SQLite-backed Durable Object classes.
The `PartyRoom` object owns each party's state; `PartyDirectory` owns the
active-party summaries and create-rate-limit counters.

Before deployment, install the Worker dependencies and run a TypeScript check
or Wrangler dry run. Deploy only after the remaining protocol work and tests
are complete.

## Original backend contract

The migration target is the Go service in `../backend`. Preserve its JSON
field names, status codes, token secrecy, WebSocket subprotocol behavior,
queue rules, and playback clock semantics. See `../backend/README.md`.
