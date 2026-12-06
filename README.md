# Lumra

Minimal, premium-feeling photo delivery: create a gallery without an account, upload, publish, share one link.

- Product spec: [`docs/PRD.md`](docs/PRD.md)
- Implementation plan and task breakdown: [`docs/PLAN.md`](docs/PLAN.md)
- Architecture decisions: [`docs/ADR`](docs/ADR)

## Layout

```
apps/web            Next.js App Router (Vercel) — UI, API route handlers, auth, Stripe
apps/media-gateway  Cloudflare Worker — authorizes and streams private R2 media
apps/worker         Cloudflare Worker — queue consumers, cron jobs (outbox relay, purge, metering/Stripe export), app email via Resend
apps/image-processor  Cloudflare Containers image — sharp/libvips + HEIC derivative generation (ADR-002)
packages/config     env schemas, product limits, rate card
packages/contracts  Zod API / queue / media-token contracts
packages/domain     pure business logic (state machines, quotas, layout)
packages/db         database access layer
packages/billing    rating, ledger, Stripe adapter
packages/media      storage keys, R2 adapter, file sniffing
packages/observability  structured logging, redaction, request IDs, Sentry scrubbing
packages/tokens     media-token signing/verification, gallery access-state store (ADR-001)
packages/ui         design tokens and shared components
infra/              Cloudflare, Supabase and Vercel configuration (see each README)
scripts/            one-off tooling (Stripe setup, Supabase email templates, GitHub issue sync)
tests/              e2e (Playwright); security and performance are placeholders (T34/T35)
```

## Getting started

Requires Node 22+ and pnpm 10 (`corepack enable`).

```sh
pnpm install
cp apps/web/.env.example apps/web/.env.local
pnpm dev                 # all apps via Turborepo
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build   # what CI runs on PRs
pnpm test:db             # Supabase-backed suites (local stack required, infra/supabase/README.md)
pnpm e2e                 # Playwright (starts the web app); CI runs it only on manual dispatch
```
