# AstroTune Cloudflare API

This directory is the separate Cloudflare Worker backend. The existing
`astrotune-web` Worker remains the static website and must not be replaced.

## Current status

**Scaffold only — not a replacement for the Render backend yet.**

Implemented:
- `GET /healthz`
- `GET /api/time`
- Cloudflare Durable Object binding and SQLite-backed class declaration
- CORS allowlist for the current static UI origin

Not implemented yet:
- Party creation, joining, leaving, snapshots, and preview
- Member-token authentication and authorization
- WebSocket protocol, playback synchronization, queue, and host controls
- Presence counters and badge endpoint
- Firebase Realtime Database persistence

Until those pieces are ported and tested, party routes return HTTP 501. Do not point
the production UI at this API yet and do not loosen Firebase database rules.

## Cloudflare setup

From this directory, deploy with Wrangler after dependencies are installed:

```sh
npm install --save-dev wrangler typescript
npx wrangler deploy
```

The Durable Object migration in `wrangler.jsonc` creates the `PartyRoom`
SQLite-backed Durable Object class.

## Firebase security

The Firebase Realtime Database rules should remain closed. The service-account
JSON must never be committed to GitHub or placed in frontend code. Once the
Firebase Admin REST integration is implemented, add credentials as encrypted
Cloudflare Worker secrets.

## Original backend contract

The migration target is the Go service in `../backend`. Preserve its JSON field
names, status codes, token secrecy, WebSocket subprotocol behavior, queue rules,
and playback clock semantics. See `../backend/README.md` for the documented
wire protocol.
