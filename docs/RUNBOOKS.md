# Runbooks

Filled in as the relevant systems land (T13, T38). Each runbook: symptom → dashboards/queries → mitigation → follow-up.

- [x] [Queue backlog > 30 min / DLQ growth (T12)](#queue-backlog--dead-letter-queue)
- [ ] Upload finalize error rate > 2% (T10)
- [x] [Gallery access state out of sync / gateway 403s (T20)](#gallery-access-state-kv-sync-t20)
- [x] [Deleted media / galleries not purged from R2 (T13)](#physical-deletion-purge-t13)
- [ ] Media gateway 5xx > 1% for 10 min (T20)
- [x] [Stripe webhook unresolved > 15 min / billing state (T29–T33)](#stripe-webhooks-and-billing-state-t29t33)
- [x] [Billed vs internal drift > 10% / meter export failures (T31)](#meter-export-and-reconciliation-t31)
- [x] [Viral / scraped gallery serving cost (no delivery cap, ADR-008)](#viral--scraped-gallery-serving-cost-adr-008)
- [ ] Suspected unauthorized disclosure — P1 incident (T34)
- [ ] Database restore from PITR (T37)
- [ ] Disable uploads / checkout via feature flag; read-only mode (T38)

## Auth and guest claim (T05/T07)

See [AUTH.md](AUTH.md) for the flow, the hosted Supabase email-template and redirect setup, and
the manual QA script.

- Users report "no code in the email" or "link only works on one device": the hosted project is
  still using Supabase's default templates. Run `node scripts/supabase-apply-email-templates.mjs` (AUTH.md).
- Sign-in emails not arriving or rate-limited: check Supabase Auth → SMTP (Resend, `smtp.resend.com`:465,
  user `resend`, sender `noreply@lumra.photos`) and the Resend dashboard → Logs. The SMTP key is a
  separate Resend API key from the Worker's `RESEND_API_KEY`. Supabase Auth logs (Logs → Auth, or
  `query_logs` source `auth_logs`) show the SMTP error on `POST /otp` with status 500
  `unexpected_failure`; the web app logs `otp send failed` (error level) and tells the user the
  problem is on our side. `550 The associated domain with your API key is not verified` means the
  SMTP key is restricted to a domain that is not verified in Resend or does not match the sender:
  create a new key (Sending access, domain `lumra.photos`, which must show Verified) and paste it
  in Supabase Auth → SMTP settings → password.
- Claims refused: grep logs for `guest claim refused` and its `reason`
  (`no_capability` = a different browser, `session_expired`, `capability_mismatch`). The client
  always sees a 404.
- **Abandoned guest drafts (FR-A03):** a draft expires 24 h after creation. The worker's `*/15`
  reconcile tick (`guest draft sweep finished`, then `deletion sweep finished`) soft-deletes
  expired, unclaimed drafts (`galleries.status = 'deleted'`, pending `upload_sessions` →
  `expired`) and writes a deduplicated `gallery.delete` outbox row per gallery, so the normal
  purge removes the R2 originals and derivatives ("Physical deletion purge" below). Logs:
  `expired guest drafts` (count) and `guest draft sweep failed`. A backlog is drained at up to
  2,000 drafts per tick. The `guest_sessions` row (hashed capability, counters) is kept. Dry-run
  check: `select count(*) from galleries g join guest_sessions s on s.id = g.guest_session_id
where s.expires_at < now() and g.status = 'draft' and g.owner_id is null and g.deleted_at is
null and s.claimed_at is null;` should stay near zero. Abandoned multipart uploads are also
  aborted by the originals bucket lifecycle rule (2 days).

## Application email (Resend, `email.send`)

Billing notices and spend-cap alerts go out from the worker through Resend (BILLING.md
"Notifications"). Sender `Lumra <noreply@lumra.photos>` on the verified `lumra.photos` domain.

- **Set up / rotate the key:** create a Resend API key with sending access restricted to
  `lumra.photos`, then `wrangler secret put RESEND_API_KEY --env production` (run from
  `apps/worker`; no redeploy needed for a secret change). Optional vars `EMAIL_FROM`,
  `EMAIL_REPLY_TO`, `APP_URL` go in the worker's `vars` or `--var`.
- **Nothing is sent:** grep worker logs for `email not sent: RESEND_API_KEY not set` (secret
  missing), `email not sent: account has no address` (empty `profiles.email`), `email rejected by
provider` (4xx: `status`/`reason` say why, e.g. `validation_error`, `invalid_from_address`, 401/403
  bad key or unverified domain) and `email delivery will be retried` (429/5xx; the queue retries,
  then the DLQ). Confirm in Resend dashboard → Logs / Emails by the idempotency key
  (`email:<template>:<account>:<instant>`).
- **Replay:** emails sent before the key existed were acked and not queued again. Re-enqueue by
  resetting the `job_outbox` row (same dedupe key) only if the notice is still relevant; the
  `Idempotency-Key` prevents double sends within 24 h.
- **Never** log or paste recipient addresses or the key into tickets; use the account id.

## Gallery access state (KV sync, T20)

**Flow** (ADR-001): any change to a gallery's access-relevant fields (publish, password, expiry,
suspension, delete) calls `enqueueAccessStateSync` in the same transaction → `job_outbox` row
`gallery.access_changed` → worker relay → `lumra-jobs-<env>` → handler
`apps/worker/src/handlers/access-state.ts` re-reads the gallery (+ owner billing) from Postgres
and writes `gallery:{id}` in the `ACCESS_STATE` KV namespace. `gallery.delete` writes a tombstone
(`deleted: true` → gateway 404). Drafts write nothing (missing doc → no restriction: the gateway serves any verified token, since
publication is checked at mint time — ADR-001 "Missing document"). Handler is
idempotent: duplicates/reordering converge on the current DB state.

**Setup (T38):** create the namespace once per env (`wrangler kv namespace create
lumra-access-state-<env>`) and put the **same** `id` under `ACCESS_STATE` in both
`apps/worker/wrangler.jsonc` and `apps/media-gateway/wrangler.jsonc`. Without explicit ids
wrangler auto-provisions a separate namespace per Worker: the gateway then never sees a document,
so it serves valid tokens but cannot enforce revocation, expiry, suspension or deletion before the
token's ≤ 5 min expiry.

**Symptoms:** recipients see broken images (gateway 403 `revoked` / 404) although the gallery page
renders; or a changed password still serves media beyond ~1 min.

**Gateway fixes need a Worker deploy.** `.github/workflows/deploy-workers.yml` deploys
`apps/media-gateway` and `apps/worker` to production on every merge to `main` that touches them or
a package they bundle (`packages/tokens`, …), then checks that `GET https://media.lumra.photos/health`
reports the merged commit. Check the run in GitHub Actions after merging a Worker change; if it
failed or was skipped, re-run it with **Run workflow** (pick the Worker) or deploy by hand
(`pnpm --filter @lumra/media-gateway exec wrangler deploy --env production --var COMMIT_SHA:$(git rev-parse HEAD)`).
It needs the `CLOUDFLARE_API_TOKEN` secret (repository or `production` environment). Example: the "missing
document allows" fix (ADR-001) sat undeployed on the gateway, so first publishes still 404'd for
~60 s. The recipient page re-mints and retries a failed preview with back-off
(`PUBLIC_GALLERY.imageRetryDelaysMs`, ~67 s total), so short propagation windows (a password change
reaching KV, a transient 503) heal without a reload; a gallery that stays blank beyond that is a
real denial — check the gateway's `media request denied` log `reason`.

1. Check the outbox: `select event_name, attempt_count, last_error, available_at from job_outbox
where aggregate_id = '<gallery id>' and processed_at is null;` and the DLQ for
   `gallery.access_changed` messages (see below).
2. Compare `galleries.access_version` with the KV doc:
   `wrangler kv key get --binding ACCESS_STATE "gallery:<id>" [--env …]`. Higher in Postgres =
   KV lagging (403 until fixed); `deleted: true` while the gallery is live = stale tombstone.
3. **Fix one gallery:** insert a fresh outbox row (what `enqueueAccessStateSync` writes) or replay
   the DLQ message. **Fix all:** run `reconcileAccessStates` (exported from the same module;
   T13 schedules it) — it rewrites every published/deleted gallery and also applies time-based
   billing suspension (past-due grace elapsing).
4. KV is eventually consistent (~60 s across edge locations); a correct write that is "not yet
   visible" elsewhere resolves on its own. New tokens are never minted for a locked/expired
   gallery because the web app checks Postgres directly.

**Token minting (T20):** the web signs with the first `MEDIA_TOKEN_SECRET` entry. The public
gallery payload carries preview URLs for the first 48 items + hero; the client mints the rest via
`POST /api/v1/public/galleries/{slug}/media-tokens` (≤ 100 ids/call, per-IP rate limit
`publicMediaTokens`). A spike of `rate_limited` on that route usually means a scraper — see
`RATE_LIMITS` in `@lumra/config`.

**Password brute force (T19):** `galleryUnlock` (per IP, 10 / 15 min, Turnstile above 5 when
configured) and `galleryUnlockPerGallery` (300 / 15 min across all IPs). Logs:
`rate limited` with `rule`. Sessions live in `gallery_access_sessions` (token hash only); revoke
all sessions of a gallery by bumping `galleries.access_version` (+ enqueue the KV sync).

## Queue backlog / dead-letter queue

**Pipeline** (ADR-002): web finalize writes `job_outbox` and kicks the worker
(`POST /internal/relay`, see below) → the worker publishes due rows to `lumra-jobs-<env>`; the cron
(`* * * * *`, relays for ≤ 55 s per tick) is the fallback → `media.uploaded` consumer (batches of
≤ 4, run concurrently on distinct processor slots) → image-processor container → derivatives in R2

- `media_variants`. Failed jobs retry with exponential backoff (20 s … 15 min); jobs that hit a
  deadline retry after 5 s, 15 s, 60 s, 180 s, 600 s. After `max_retries: 5` they land in
  `lumra-jobs-dlq-<env>`. Poison (schema-invalid) messages are logged as `invalid queue message`
  and acked, never retried. Valid messages whose type has no handler (e.g. `guest.expire` today)
  are logged as `no handler registered; message dropped` (error, with `type` and `dedupeKey`, plus a
  Sentry event) and acked — retrying could never succeed and only parked them in the DLQ, which has
  no consumer. Once the handler ships, re-queue them from the outbox:
  `update public.job_outbox set processed_at = null, available_at = now() where event_name = '<type>' and …;`

**Deadlines**: nothing in the worker may wait forever. Postgres: `connect_timeout` 5 s, idle 2 s,
`fetch_types` off (direct connections also get `statement_timeout` 15 s; behind Hyperdrive the
worker uses prepared statements and relies on its own deadlines). Each DB call ≤ 15 s, each R2 call
≤ 20 s, each job ≤ 120 s, each relay pass ≤ 20 s, each cron tick ≤ 55 s, `sql.end` ≤ 2 s. A fired
deadline logs `deadline exceeded` (warn) with `step`, `limitMs` and the step timings so far.

**Symptoms**: oldest-message age on `lumra-jobs-*` > 30 min; DLQ message count growing; media stuck
in `uploaded`/`processing`; unprocessed `job_outbox` rows. Workers Observability showing
invocations with outcome `exceededWallTime` (≈ 900 s) on the cron or queue handler means a call
hung without a deadline — that is a bug since the stall fix; look for the last log line of that
invocation.

**Look first**

1. Worker logs (Workers Observability, `service: "worker"`): `job failed` entries grouped by
   `type`/`error`; `deadline exceeded` grouped by `step` (`db.*` ⇒ Postgres/Hyperdrive,
   `r2.*`, `processor.process`, `relay pass (cron|kick)`); `outbox publish failed`;
   `invalid outbox row`. Healthy traffic shows `cron tick started/finished` every minute,
   `relay pass` with `claimed`/`published`/`ms`, and per job `job started` → `job finished` with
   `steps` (`db.getForProcessing`, `r2.originals.get`, `processor.process`, `r2.derivatives.put`,
   `db.complete`, in ms).
2. Processor logs (`service: "image-processor"`): `process failed` with `code`. A burst of
   `processor_unavailable` means the image lost its HEVC decoder (bad deploy; roll back the
   container). `processor_busy` means too few instances: raise `max_instances` /
   `PROCESSOR_POOL_SIZE`.
3. Outbox lag (service role / SQL editor):

   ```sql
   select count(*) as due, min(available_at) as oldest, max(attempt_count) as max_attempts
   from public.job_outbox where processed_at is null and available_at <= now();
   select id, event_name, attempt_count, last_error from public.job_outbox
   where processed_at is null and attempt_count > 0 order by attempt_count desc limit 20;
   ```

4. Stuck media: `select status, count(*) from public.media where status in ('uploaded','processing')
and updated_at < now() - interval '30 minutes' group by 1;` (the stuck-media reconciler below
   re-enqueues these; anything older than 30 minutes means it is not running).

**Stuck-media reconciler** (every 15 minutes, `media reconcile finished` / `reconciled stuck media`
in worker logs): media still `uploaded`/`processing` for `MEDIA_RECONCILE.staleAfterMs` (30 min,
longer than the 15 min queue back-off; `markProcessing` refreshes `updated_at` on every retry)
whose `media.uploaded` outbox row is already published has lost its queue message (all 5 retries
used up and parked in the consumer-less DLQ, e.g. `processor_busy` during a large bulk upload).
The reconciler resets that outbox row (`processed_at = null`, `attempt_count + 1`) so the
every-minute relay publishes it again. After `maxRequeues` (5) it marks the media `failed` with
`processing_timeout` instead of looping. Before it existed (incident 2026-12-14: gallery
`9i8YPQn5`, 75 media stuck since 2026-11-20 across 4 galleries) such media stayed in `processing`
forever; re-enqueue one by hand with the SQL under Mitigate.

**Mitigate**

- Transient outage (processor, R2, Postgres): fix the cause, then replay the DLQ. Replays are
  safe: the consumer is idempotent (`ready`/`failed`/deleted media are acked without work).
  ```sh
  # once per environment
  pnpm --filter @lumra/worker exec wrangler queues consumer http add lumra-jobs-dlq-<env>
  # inspect without consuming
  CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… \
    node apps/worker/scripts/replay-dlq.mjs --from lumra-jobs-dlq-<env> --to lumra-jobs-<env> --dry-run
  # replay (optionally --type media.uploaded --limit 500)
  CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… \
    node apps/worker/scripts/replay-dlq.mjs --from lumra-jobs-dlq-<env> --to lumra-jobs-<env>
  ```
- Kick the relay by hand (publishes due outbox rows now instead of waiting for the cron; safe to
  repeat — it only runs `relayOutbox`, rows are claimed with `SKIP LOCKED`):
  ```sh
  curl -fsS -X POST -H "Authorization: Bearer $WORKER_KICK_SECRET" \
    https://<worker-host>/internal/relay   # 202 accepted | 401 bad token | 503 secret not set
  ```
  The web app sends the same request after every finalize when `WORKER_URL` and
  `WORKER_KICK_SECRET` are set on Vercel; the worker needs the same `WORKER_KICK_SECRET`
  (`wrangler secret put WORKER_KICK_SECRET --env production`, ≥ 32 characters). Kick failures
  show as `worker relay kick failed/rejected` (warn) in web logs and cost only latency.
- Media stuck in `uploaded` whose outbox row is already `processed_at` (message lost or DLQ'd):
  re-enqueue by resetting the row, then kick:
  `update public.job_outbox set processed_at = null, available_at = now() where event_name = 'media.uploaded' and aggregate_id in (select id from public.media where status in ('uploaded','processing') and updated_at < now() - interval '15 minutes');`
- Outbox rows failing to publish: `last_error` says why; they retry on their own with backoff
  (capped at 1 h). To force an immediate retry after a fix:
  `update public.job_outbox set available_at = now() where processed_at is null and attempt_count > 0;`
- `invalid outbox payload` rows are producer bugs: fix the writer, then correct or delete the row.
- A single file repeatedly timing out or crashing the processor ends in the DLQ; do not replay it
  blindly. Mark it failed instead:
  `update public.media set status = 'failed', failure_code = 'processing_timeout' where id = '…' and status = 'processing';`

**Follow-up**: record the incident, the replay counts printed by the script, and whether alert
thresholds need tuning.

## Physical deletion purge (T13)

**Pipeline** (FR-G06): deleting a photo (or aborting an upload) sets media `deleting` + `deleted_at`
and writes `media.delete:{mediaId}`; deleting a gallery sets it `deleted` and writes
`gallery.access_changed` + `gallery.delete:{galleryId}`. The worker's `media.delete` handler deletes
the original (`ORIGINALS`, `media.original_key`) and every variant (`DERIVATIVES`,
`media_variants.object_key`), then marks the row `deleted` (variant rows are kept). `gallery.delete`
writes the KV tombstone, then purges every media of the gallery in batches of 200, everything left
under `derivatives/{galleryId}/` and `archives/{galleryId}/` (`ARCHIVES`), and marks its
`archive_jobs` `deleted`; a run that exceeds 90 s retries and continues where it stopped. Marking
`deleted` frees plan admission (`deleting` media with a completed upload still count).

**Backstop sweep** (`*/15 * * * *`, ≤ 50 s per tick): media soft-deleted more than 1 h ago and not
`deleted` (index `media_purge_pending_idx`), and galleries deleted more than 1 h ago that still have
non-`deleted` media or archive jobs (10 per tick, oldest first), are purged the same way. Logs:
`deletion sweep finished` with `galleries`, `purged`, `objectKeys`, `invalidKeys`,
`galleriesFailed`, `mediaBatchesFailed`, `budgetExhausted`; per job `media purge finished` /
`gallery purge finished`. Logs carry ids and counts only, never object keys.

**Symptoms**: rows in `deleting` for more than a few hours; `deletion sweep finished` with
`galleriesFailed`/`mediaBatchesFailed` > 0 or `budgetExhausted: true` on consecutive ticks;
`purge refused: … is not deleted` (a message named live data — a producer bug).

```sql
select count(*), min(deleted_at) from public.media where deleted_at is not null and status <> 'deleted';
select g.id, g.deleted_at from public.galleries g where g.deleted_at is not null
  and exists (select 1 from public.media m where m.gallery_id = g.id and m.status <> 'deleted');
```

**Mitigate**: R2/Postgres outage → nothing to do; the sweep catches up once healthy (the purge is
idempotent and safe to run concurrently). `purge skipped invalid object keys` means a stored key
doesn't match the key scheme; those objects are left for the R2 orphan reconcile — inspect the row.

**Gateway window**: the gateway does not check per-media deletion. A media token issued before the
delete (≤ 5 min TTL + 30 s skew) can still fetch the preview — from R2 until the purge removes it, or
from the gateway's edge cache — and no new tokens are minted for `deleting` media. Cached preview
bytes are not evicted by the purge; each colo's copy expires **≤ 1 h** after it was cached
(`EDGE_CACHE_TTL_SECONDS`), inside FR-G06's 24 h. See [Media edge cache](#media-edge-cache-83).
Gallery deletion is enforced at once through the KV tombstone and the `access_version` bump (checked
before the cache).

## Stripe webhooks and billing state (T29–T33)

**Setup** (once per Stripe mode; see [BILLING.md](BILLING.md#stripe-setup-scriptsstripe-setupmjs)):

1. `STRIPE_SECRET_KEY=sk_… node scripts/stripe-setup.mjs --app-url https://www.lumra.photos`
   (`--dry-run` first). It prints product/price/meter/portal ids; nothing needs to be copied into env.
2. Stripe Dashboard → Developers → Webhooks → add endpoint
   `https://www.lumra.photos/api/v1/billing/webhook` with events `checkout.session.completed`,
   `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`,
   `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `invoice.voided`,
   `invoice.marked_uncollectible`.
   Copy its signing secret.
3. Vercel → project env (Production; Preview with test keys): `STRIPE_SECRET_KEY`,
   `STRIPE_WEBHOOK_SECRET`. Redeploy. Locally: `stripe listen --forward-to
localhost:3000/api/v1/billing/webhook` prints a `whsec_…` for `.env.local`.

**Price change (rate v1 → v2, $0.10 → $0.05/GB-month)**, order per Stripe mode (test first):
(1) apply migration `20261116000100`; (2) `node scripts/stripe-setup.mjs --dry-run`, then without
`--dry-run` (creates `lumra_pro_storage_overage_v2`, archives `…_v1`); (3) deploy web + worker immediately
(Checkout resolves `…_v2` by lookup key; the old build needs the v1 price active); (4)
`node scripts/stripe-setup.mjs --migrate-subscriptions --dry-run`, then for real. Verify with
`select plan_id, rate_version, decision from public.plan_rate_versions` and a test-mode Checkout. A
`billing reconciliation mismatch` for an invoice finalised between steps 3 and 4 is expected: compare
the Stripe invoice lines with the rate of the period's highest `rating_version`.

**Symptoms**: Stripe shows failing deliveries; a customer paid but `/account` still says Free;
`stripe webhook signature rejected` in logs (wrong secret / wrong mode); 503s on the webhook
(env not set — Stripe keeps retrying for 3 days, so setting the env recovers everything).

```sql
-- Unhandled or failing events (payloads are not stored; look them up in Stripe by id).
select provider_event_id, event_type, status, attempt_count, last_error, received_at
from public.provider_webhook_events where status in ('received', 'failed') order by received_at;
-- One account's billing state.
select status, stripe_customer_id, stripe_subscription_id, stripe_subscription_status,
       past_due_since, restricted_since, canceled_at, subscription_event_at
from public.billing_accounts where user_id = '…';
```

**Mitigate**: fix the cause, then **resend the event from the Stripe Dashboard** (processing is
idempotent; handled events are no-ops). Never edit `status` by hand without also enqueueing
`select public.enqueue_owner_access_sync('<user>', 'manual')` so the gateway sees the change. Galleries
are never paused for usage (ADR-008); only billing status takes them offline. Logs to grep:
`stripe webhook handled` (`outcome`, `reason`), `billing account updated from stripe`,
`spend-cap alerts recorded`, `billing sweep finished`.

## Meter export and reconciliation (T31)

**Symptoms**: `billing reconciliation mismatch` (error log), `meter event send failed`,
`meter export failed for account`, `meter export skipped: STRIPE_SECRET_KEY not set`.

```sql
select * from public.billing_reconciliations where flagged or exceeds_cap_tolerance order by created_at desc;
select idempotency_key, status, attempt_count, last_error, created_at from public.billing_exports
where status <> 'sent' order by created_at;
select * from public.billing_meter_cursors where account_id = '…';
```

**Mitigate**:

- Unsent rows retry on every run (hourly/daily). A `failed` row with `attempt_count ≥ 1000` was a
  permanent 4xx (e.g. `timestamp_too_far_in_past` after an outage > 35 days): bill that usage with a
  one-off invoice item in the dashboard and leave the row as the audit record.
- `meter export failed for account` with `reconcile: true`: exported units exceed the ledger total
  (a compensating ledger row lowered usage). Credit the customer in Stripe; never edit cursors down.
- Drift: compare the invoice lines in Stripe with the account's `usage_ledger` totals for the
  `usage_period_start`. Discounts or manual invoice items explain most drift; otherwise check unsent
  exports for that period. Overage above cap + tolerance (`exceeds_cap_tolerance`): issue the credit
  promised by the pricing page (ADR-004).
- Never resend an event by hand with a new identifier; resend the stored payload (set the row back
  to `pending` with `attempt_count = 0`).

## Viral / scraped gallery serving cost (ADR-008)

Lumra does not meter, cap or bill delivery, so nothing stops a hot gallery automatically. Every
view and download costs one Worker request; downloads and preview edge-cache misses also cost an R2
Class B read (egress itself is free). Repeat preview views from the same colo are edge hits.

**Symptoms**: R2 Class B operations or `lumra-media-gateway` requests far above baseline in the
Cloudflare dashboard; one `galleryId` dominating gateway logs (`requestId`, never full IPs).

**Mitigate**: rate-limit or challenge the hot path with a Cloudflare WAF rule on the gateway host;
if abusive, the owner (or an operator, with notice) can set a password, an expiry or unpublish the
gallery, which revokes tokens through the normal access-state sync. Never re-introduce a usage-based
pause without a PRD change. A low hit ratio on a hot gallery (see below) usually means traffic is
still on the `workers.dev` URL or spread across many colos.

## Media edge cache (#83)

**Behaviour** (ADR-001 "Edge cache"): on `media.lumra.photos`, full-body preview `GET`s are served
from the Workers Cache API (`caches.default`, per colo) **after** token + access-state checks. Key
`https://media-cache.lumra.internal/v1/{objectKey}` (never the token). Entry TTL 1 h
(`s-maxage=3600`); the client still gets `private, max-age=300`. Originals, archives, `HEAD` and
`Range` requests bypass it. On `*.workers.dev` the Cache API is a no-op and the gateway reports
`BYPASS`.

**Verify** (needs a fresh preview URL from a gallery page — tokens live ≤ 5 min; never paste one
into a ticket or log):

```sh
curl -s -o /dev/null -D - "https://media.lumra.photos/m/<token>" | grep -i x-lumra-cache   # MISS
curl -s -o /dev/null -D - "https://media.lumra.photos/m/<token>" | grep -i x-lumra-cache   # HIT
```

The second request from the same colo must say `HIT` (a different token for the same photo also
hits). Originals/archives always say `BYPASS`.

**Hit ratio:** Cloudflare → Workers & Pages → `lumra-media-gateway` → Logs, filter
`msg = "media served"` and `action = "preview"`, group by `cache`; ratio = `HIT / (HIT + MISS)`.
Mostly `BYPASS` previews means clients still use the `workers.dev` URL (check
`NEXT_PUBLIC_MEDIA_URL`). R2 Class B operations on `lumra-derivatives` should drop accordingly.
`edge cache put failed` / `edge cache match failed` warnings mean the Cache API is erroring; requests
still serve from R2.

**Purge / emergency removal:** the T13 purge does not evict cache entries; they age out within 1 h
per colo. To remove cached media sooner (e.g. a legal takedown), Cloudflare → `lumra.photos` →
Caching → Configuration → **Purge Everything** (custom-key Cache API entries can't be purged by URL),
or bump `EDGE_CACHE_VERSION` in `apps/media-gateway/src/edge-cache.ts` and deploy. Revoking access
(password change, unpublish, expiry, suspension, delete) needs no purge: it is checked before the
cache on every request.

**Cutover** (once the `lumra.photos` zone is active): `pnpm --filter @lumra/media-gateway exec
wrangler deploy --env production` (creates the `media.lumra.photos` custom domain, DNS record and
certificate), check `https://media.lumra.photos/health`, then set `NEXT_PUBLIC_MEDIA_URL=https://media.lumra.photos`
in Vercel (Production) and redeploy the web app. Rollback: set `NEXT_PUBLIC_MEDIA_URL` back to the
`workers.dev` URL and redeploy web; `workers_dev` stays enabled, so both hosts work throughout.

## Observability (T04)

Shared implementation: `packages/observability` (`@lumra/observability`) — logger, redaction,
request IDs, health payload and Sentry scrubbing. Used by `apps/web`, `apps/media-gateway` and
`apps/worker`.

### Log format

Every event is one JSON line on stdout/stderr (Vercel Runtime Logs, Cloudflare Workers Logs):

| Field                            | Meaning                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| `ts`                             | ISO-8601 timestamp                                                                       |
| `level`                          | `debug` \| `info` \| `warn` \| `error` (minimum set by `LOG_LEVEL`, default `info`)      |
| `service`                        | `web`, `media-gateway` or `worker`                                                       |
| `msg`                            | Short, stable message (`request completed`, `job failed`, …)                             |
| `requestId`                      | Request ID (web, gateway); also returned in `x-request-id` and the API envelope          |
| `traceId`                        | Queue jobs: the `requestId` of the request that enqueued the message                     |
| `route`                          | Web: route template, e.g. `GET /api/health` (raw paths are never logged)                 |
| `method`, `status`, `durationMs` | Web request completion line                                                              |
| `type`, `messageId`, `attempt`   | Worker job fields                                                                        |
| `err`                            | `{ name, message, code?, cause? }`; `stack` only at `LOG_LEVEL=debug` outside production |

Redaction runs on every field and on `msg`: values under keys such as `token`, `secret`,
`password`, `authorization`, `cookie`, `signature`, `*key`, `email` are replaced with
`[REDACTED]`; IP keys are truncated (IPv4 → `/24`, IPv6 → `/48`); free text is scanned for
JWTs, bearer credentials, Stripe/Supabase secrets, signed-URL params (`X-Amz-Signature`,
`X-Amz-Credential`, `token`, `code`, …), URL userinfo, emails and IPs. Never bypass the
logger with raw `console.*` for request data.

### Request IDs and tracing

- Inbound `x-request-id` is reused when it is a UUID / safe ID (`[A-Za-z0-9._:-]`, ≤ 64 chars);
  otherwise a UUID is generated. Every web API response carries `x-request-id` and
  `requestId` in the body; support should ask users for it from the error screen.
- Web route handlers are wrapped with `withRoute(name, handler)` (`apps/web/src/lib/route.ts`),
  which logs completion and turns unexpected errors into the standard `internal` 500 envelope.
- Producers stamp queue messages with `withTraceId(message, requestId)`, so worker logs carry
  `traceId` equal to the originating `requestId`.

**Find everything for one request:** search the ID across both fields.

- Vercel → Project → Logs: query `"<requestId>"` (or filter on the `x-request-id` response header).
- Cloudflare → Workers & Pages → `lumra-worker` / `lumra-media-gateway` → Logs
  (`observability.enabled` in `wrangler.jsonc`): JSON fields are indexed, so filter on
  `requestId` / `traceId` equal to the ID, or full-text search `"<id>"`.
- Sentry: search `requestId:<id>` (events are tagged by web, gateway and worker).

### Health probes

`GET /api/health` (web), `GET /health` (media gateway and worker) return only
`{ status: "ok", service, commit? }` with `Cache-Control: no-store`. `commit` is the first
12 characters of `VERCEL_GIT_COMMIT_SHA` (web) or the `COMMIT_SHA` var (Workers, set with
`wrangler deploy --var COMMIT_SHA:$GITHUB_SHA`). The web envelope wraps it in `data`. The
gateway returns 503 when its env is invalid. Point uptime checks at these URLs (T38).

### Sentry setup

Everything is a no-op without a DSN (local dev, CI, preview without secrets); builds never
require Sentry env.

1. Create Sentry projects `lumra-web` (Next.js) and `lumra-workers` (Cloudflare) — or one
   per Worker. In each project's Security & Privacy settings enable **Prevent Storing of IP
   Addresses** and **Data Scrubber** (defence in depth; the SDKs already send
   `sendDefaultPii: false` and scrub via `beforeSend`/`beforeBreadcrumb`).
2. Vercel env (per environment — never reuse production values in preview):

   | Variable                       | Scope         | Purpose                                                           |
   | ------------------------------ | ------------- | ----------------------------------------------------------------- |
   | `SENTRY_DSN`                   | runtime       | Server + Edge SDK                                                 |
   | `NEXT_PUBLIC_SENTRY_DSN`       | build         | Browser SDK (inlined at build time)                               |
   | `SENTRY_ENVIRONMENT`           | runtime       | Optional; defaults to `VERCEL_ENV`                                |
   | `SENTRY_ORG`, `SENTRY_PROJECT` | build         | Source map upload target                                          |
   | `SENTRY_AUTH_TOKEN`            | build, secret | Enables source map upload in `next build`; unset ⇒ upload skipped |

3. Workers: `wrangler secret put SENTRY_DSN` (per `--env`), optional vars
   `SENTRY_ENVIRONMENT`, `LOG_LEVEL`, `COMMIT_SHA`. Both Workers are wrapped with
   `withSentry` from `@sentry/cloudflare` (needs the `nodejs_compat` flag, already set).
4. Worker source maps: `wrangler deploy --outdir dist --upload-source-maps --var COMMIT_SHA:$SHA`, then
   `npx @sentry/cli sourcemaps upload --org $SENTRY_ORG --project $SENTRY_PROJECT --release $SHA dist`
   (only when `SENTRY_AUTH_TOKEN` is set). Not yet wired into `deploy-workers.yml` (T38).
5. Verify (T04 acceptance): trigger a test error in each runtime in staging and confirm the
   event shows the `requestId` tag and contains no tokens, emails or full IPs.
