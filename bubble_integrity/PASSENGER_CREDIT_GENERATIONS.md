# Passenger-credit request generations (Development draft)

This change is not a rollout. It requires migration 011 and the existing private
Development-only authenticated server connection. Keep the passenger mutation
flag off until Bubble enforces the contract. Do not expose these calls to a user
session or trust request fields sent directly by a client.

## Persisted effects and authoritative identity

- A connection is still the canonical passenger + driver + trip triple.
- For a new versioned request, Bubble creates a *new persisted unpublished
  request or equivalent authoritative intent record* and sets
  `connection.generation_id` to that record's Bubble ID. If the first attempt
  was a chat message instead, use its persisted parent connection intent.
  A later message within the same attempt reuses the same generation.
- For reapply after cancellation, Bubble sends `generation_id` and
  `previous_generation_id` on private `reserve`. The prior value must be the
  authoritative cancelled generation; explicit JSON null is accepted only
  for legacy connections that were never versioned. A missing value, a stale
  predecessor, a reused generation or a previously charged connection cannot
  reopen. Generations cannot be reused on another triple.
- Capture and release for a connection send only its current `generation_id`
  alongside `driver_id` and `trip_id`, plus the stable persisted event ID in
  the top-level `event_id`. Keep that event ID and generation immutable when
  replaying. After legitimate reapply, even an already-audited old event
  receives 409 and cannot mutate the new hold. No-generation callers remain
  compatible with unversioned rows only.
- For linked alert/group requests, a cancelled individual connection may
  reopen only under the same active held origin and does not reserve again.
  An independently cancelled direct request gets a new hold if funds and
  expiry permit. Never reopen after final capture. An expired already-closed
  origin cannot be reactivated by a new individual request.

## Deploy/rollback boundary

Apply 011 before using the new code. Before any code-only rollback to a version
that does not understand generations, disable passenger mutation at both server
and Bubble; preserve the migration and audit generations. Without Bubble using
the authoritative generation, reapply is intentionally unavailable. The test
suite uses isolated PostgreSQL and no shared database, checkout or deployment.
