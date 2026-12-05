# Parley: realtime chat rooms on WebSockets, MongoDB and Redis

[![CI](https://github.com/Seifwaelaz/parley/actions/workflows/ci.yml/badge.svg)](https://github.com/Seifwaelaz/parley/actions/workflows/ci.yml)

Create a room, share the link, chat. No sign-up. Built to show **realtime systems that scale
horizontally** and **document-database modelling** in TypeScript: **Socket.IO** over WebSockets,
**MongoDB**, **Redis pub/sub**, a **Hono** REST API, and a **React 19** SPA, deployed on **Vercel**.

**Live demo:** https://parley-fawn-iota.vercel.app

![Chat room with stats panel](docs/room.png)

## Features

- Rooms by link with guest identities (signed tokens, no accounts)
- Live messages, typing indicators, presence ("2 online")
- Emoji reactions, editing and deleting your own messages, room-owner moderation and rename
- Infinite scroll through history, **automatic catch-up after reconnecting**, optimistic sending
  with retry
- Room stats (activity per hour, most active people, reactions) from one aggregation pipeline
- Rooms expire after 30 days without messages (MongoDB TTL index)

## Architecture

```mermaid
flowchart LR
  A[Alice's browser] <-->|WebSocket| I1[Instance 1]
  B[Bob's browser] <-->|WebSocket| I2[Instance 2]
  I1 <-->|pub/sub| R[(Redis)]
  I2 <-->|pub/sub| R
  I1 --> M[(MongoDB)]
  I2 --> M
```

On Vercel, each WebSocket is pinned to one Function instance, and two people in the same room are
usually on **different** instances. When Alice sends a message, instance 1 stores it in MongoDB
and emits it to the room. The **Socket.IO Redis adapter** publishes that emit through Redis, so
instance 2 delivers it to Bob. Presence also lives in Redis, so every instance sees the same
"who's online". A test covers this directly: a client on server A sends, and a client on server
B receives.

```
src/
├─ http/app.ts          Hono REST API: guests, rooms, history, stats, health
├─ realtime/socket.ts   Socket.IO: auth, events, rooms, presence heartbeats
├─ services/            rooms · messages · presence (MongoDB + Redis logic)
├─ db/mongo.ts          connection, JSON Schema validators, indexes
├─ lib/                 signed guest tokens, token-bucket rate limiter
└─ create-server.ts     one Node HTTP server for both REST and WebSockets
api/server.ts           Vercel entrypoint (exports the server)
web/                    React SPA (Vite + Tailwind)
```

## Design decisions

**Why MongoDB here.** Chat data is document-shaped: a message embeds its author (denormalized,
since names shown in old messages shouldn't change retroactively) and its reactions
(`{ "🎉": [guestIds] }`, always read with the message). The project uses MongoDB features that
matter in practice:

- **Atomic pipeline update for reactions:** "add me if absent, otherwise remove me" runs inside
  the database as one operation, so double clicks and concurrent users can't race into a wrong
  state (tested with concurrent toggles).
- **Cursor pagination on `_id`:** ObjectIds are time-ordered, so `_id < cursor` gives stable,
  index-backed pages at any depth (a test checks the query plan has no `COLLSCAN`). `_id > lastId`
  is the reconnect catch-up query.
- **Idempotent sends:** a unique index on `(roomId, clientId)` turns a retried send into a lookup
  instead of a duplicate message.
- **TTL indexes** delete idle rooms and old messages with no cron job.
- **JSON Schema validators** make the database itself reject malformed documents.
- **Aggregation `$facet`** computes all room stats in one round trip.

**Reconnects are normal, not exceptional.** Vercel closes WebSockets at the function's maximum
duration (5 minutes on Hobby), and phones drop connections all the time. The client tracks the
last message id it saw and fetches everything after it on every reconnect, so no message is lost
or duplicated. The browser test cuts Bob's network, has Alice post, and checks that Bob catches up.
Idle tabs disconnect after a minute hidden, which keeps free-tier function usage low.

**Why Hono + a SPA instead of Next.js.** Next.js has no WebSocket upgrade API, and Socket.IO needs
a Node HTTP server. A chat room also doesn't benefit from server rendering. Hono serves the REST
API on the same server as Socket.IO and is tested without a network (`app.request`). It also
gives the portfolio some range (project 1 is Next.js, project 2 is Fastify).

**Guest identity without accounts.** The server signs `{id, name, color}` with HMAC-SHA256.
Clients can't forge or edit a token, so nobody can post as someone else, and there's no session
table. The room creator gets an owner key (stored hashed) for moderation.

**Abuse limits.** A token bucket per guest (Redis + Lua) allows short bursts but caps the
sustained rate, unlike a fixed window. Room creation is limited per IP. Typing events are
throttled and `volatile` (dropped rather than queued, since a stale "typing…" is useless).

## Testing

31 tests (Vitest) against a **real `mongod`** (mongodb-memory-server) with two app
instances sharing Redis. CI runs them again against **MongoDB 8 and Redis 7 containers**. Covered:
cross-instance delivery, deduplicated retries, rate limiting, auth and token forgery, edit and
delete permissions, concurrent reactions, pagination and catch-up, aggregation stats, presence
(including sockets of a crashed instance aging out), typing, schema validation and index usage.

The UI was also tested end to end with two browsers: messages, presence, typing, reactions, edits,
deletes, and catch-up after going offline.

## Running locally

Requires Node 24. No database or Redis install needed.

```bash
npm install
npm run dev      # API on :3001 (in-memory MongoDB) + Vite on http://localhost:5173
```

| Script                 | Purpose                                             |
| ---------------------- | --------------------------------------------------- |
| `npm run check`        | lint + typecheck (API + SPA) + format check + tests |
| `npm run db:setup`     | apply validators and indexes to `MONGODB_URL`       |
| `docker compose up -d` | optional real MongoDB + Redis                       |

## Deploying (all on free tiers)

1. Create a Vercel project and add **Upstash Redis** from the Vercel Marketplace (one free
   database can be shared with other apps: keys and pub/sub channels are namespaced by
   `REDIS_KEY_PREFIX`). Create a free **MongoDB Atlas** cluster at cloud.mongodb.com (allow
   access from `0.0.0.0/0`, since Vercel has no fixed IPs), then add `MONGODB_URL` and
   `TOKEN_SECRET` with `vercel env add`.
2. Add GitHub secrets: `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`
   and optionally `VERCEL_AUTOMATION_BYPASS_SECRET` for preview smoke tests. MongoDB indexes and validators are applied by the Vercel build (`npm run build:vercel`).
3. Push to `main`. CI runs, then the deploy workflow applies indexes, deploys, and smoke-tests.

> WebSockets on Vercel Functions became generally available in 2026. Everything is verified
> locally and in CI against real MongoDB and Redis. Check the live deploy after your first push.
