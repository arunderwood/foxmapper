# Deploying without interrupting a hunt

Merging to `main` deploys, and Render also redeploys the relay on its own for maintenance. Either can
land in the middle of a hunt, so a deploy has to be something nobody in the field notices.

One instance is enough for that. Render replaces it by overlap, not by restart:

1. The new instance starts. The old one keeps all the traffic.
2. When `/health` passes, new requests go to the new instance. If it never passes, Render cancels
   the deploy after 15 minutes and the old instance carries on.
3. 60 seconds later the old instance gets SIGTERM.
4. If it is still running 30 seconds after that, it gets SIGKILL.

An SSE stream stays on the old instance until step 3, so **every connected client reconnects once per
deploy**. The relay ends the stream with a short `retry:`, the browser comes straight back to the new
instance, and `Last-Event-ID` fills in whatever arrived in between. The gap is about a quarter of a
second plus the time to connect.

## The rules

**Two versions run at once, for over a minute.** Both serve the same database and the same hunts, and
an old browser tab can be talking to either. So:

- A migration must leave the previous release working. Add first, and remove only in a later deploy,
  once nothing running still needs what is being removed.
- An API or event change must be readable by the client already open on someone's phone.
- Anything two clients both need to see goes through Postgres. In-process state is private to one
  instance and is lost in a deploy; the rate limiter is the only thing that can afford that.

**`/health` means ready.** It is what moves traffic, so the relay opens its port only once the
database is connected and migrated. It does not check the database after that: Render restarts an
instance that fails for 60 seconds, and restarting the relay does not repair Postgres.

**Stopping is prompt, and bounded.** On SIGTERM the relay stops accepting connections, ends its
streams, and gives requests in flight up to `DRAIN_DEADLINE`. That must stay below the 30 seconds in
step 4. A new handler that does not finish by itself has to watch `AppState::shutdown`, as the SSE
stream does.

**A client may lose its connection at any moment.** Appends are idempotent by report id and reads
resume from a cursor, so retrying is always safe. That is what makes the rest of this work, and it
covers the failures below as well.

**Never attach a disk to the service.** Render then stops the old instance before starting the new
one, which ends zero-downtime deploys.

## What one instance does not cover

The relay is unreachable, usually for a few minutes, when Render's host under it fails or when the
Postgres instance goes down for maintenance. A second relay instance would cover the first and not the
second. Phones keep recording in both cases and send what they queued afterwards.

## Known gaps

- **A release that adds a migration cannot be rolled back.** The older build refuses to start against
  a database holding a migration it does not know (`VersionMissing`). The running release is
  unaffected, but the way out is to deploy a fix forward.
- **A missing asset is answered with `index.html` and a 200.** A page load that straddles step 2 can
  ask the new instance for a script only the old one had, and get HTML. The service worker then caches
  that response under the script's name.

## Checking it

`server/tests/shutdown.rs` covers the relay's half: the signals, open streams, and a stalled request.
In production, each deploy should log `shutting down` from the old instance about a minute after the
new one logs `relay listening`. If that line is missing, the instance was killed.

Render's side is documented under [Deploys](https://render.com/docs/deploys),
[Health checks](https://render.com/docs/health-checks) and
[Platform maintenance](https://render.com/docs/platform-maintenance).
