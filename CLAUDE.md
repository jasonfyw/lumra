# Lumra — agent working agreement

Read `docs/PRD.md` (spec), `docs/PLAN.md` (task breakdown, T01–T40; its status line says what has shipped) and relevant `docs/ADR/*` before starting a task. Feature docs live next to them: `docs/AUTH.md`, `UPLOADS.md`, `GALLERIES.md`, `DOWNLOADS.md`, `BILLING.md`, `RUNBOOKS.md`, `RELEASE.md`; infra setup is in `infra/*/README.md`.

## Layout

- `apps/web` Next.js App Router on Vercel (UI, `/api/v1/*` route handlers, auth, Stripe). `apps/media-gateway` Worker that authorizes and streams private R2 media. `apps/worker` Worker for queue consumers, cron jobs and Resend email. `apps/image-processor` Cloudflare Containers image (Node + sharp/libheif).
- `packages/*`: `config`, `contracts`, `domain`, `db`, `billing`, `media`, `observability`, `tokens`, `ui`. Schema SQL is in `infra/supabase/migrations`; `packages/db/src/schema.ts` mirrors it and a test fails on drift.
- `tests/e2e` Playwright; `tests/security` and `tests/performance` are mostly placeholders (T34/T35); gateway security rows are tested in `apps/media-gateway/src/gateway.test.ts`.

## Rules (PRD §13–14)

- One task = one bounded PR with tests and docs. Reference the task ID (e.g. `T10`) in the branch/PR title.
- Change contracts (`packages/contracts`) and schema (`infra/supabase/migrations`) first, then implementations.
- Business logic lives in `packages/domain` / `packages/billing` — never duplicated between web and Workers.
- Every state-changing endpoint has an authorization test. Every metered action has ledger coverage.
- Every DB change includes a migration plus a rollback/forward-fix note in the PR.
- Never send media bytes through Vercel route handlers. Never make R2 buckets public. No video in v1.
- Money is integer micro-USD. Bytes are `BIGINT`/`number` integers, decimal GB.
- Don't add scope not in the PRD; record conflicts as an ADR plus a regression test.
- Don't switch framework/storage/auth stack without a PRD change.
- Next.js here is a newer major than most training data: read `apps/web/AGENTS.md` and the guides in `node_modules/next/dist/docs/` before changing web code.

## Commands

```sh
pnpm install
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build   # what the CI `check` job runs (PRs only)
pnpm format            # prettier --write (it also formats Markdown; CI fails on unformatted files)
pnpm test:db           # DB suites; needs the local Supabase stack (below) and Docker
pnpm e2e               # Playwright (tests/e2e); set PLAYWRIGHT_CHROMIUM_EXECUTABLE to reuse a preinstalled Chromium
pnpm --filter @lumra/web dev
pnpm dlx supabase@latest start --workdir infra   # local Postgres/Auth; see infra/supabase/README.md
```

CI: `ci.yml` (format, lint, typecheck, test, build) on every PR; `db.yml` (`pnpm test:db`) and `image-processor.yml` only when their paths change; `e2e.yml` is manual (`workflow_dispatch`), so run `pnpm e2e` locally before a PR that touches UI or upload flows. Squash-merge into `main`. On merge, Vercel deploys the web app and `deploy-workers.yml` deploys `apps/media-gateway` / `apps/worker` to production when they (or a package they bundle) changed; it can also be run by hand (`workflow_dispatch`). The PR template (`.github/pull_request_template.md`) carries the definition of done.

## Conventions

- TypeScript strict; Zod schemas are the source of truth and types are inferred from them.
- Internal packages export TS source (`./src/index.ts`); no build step.
- Shared packages must run in Workers: Web APIs only, no Node built-ins unless the file is server-only.
- API responses use `{ data, error, requestId }` (see `apps/web/src/lib/api.ts`).
- Env vars are validated in `packages/config/src/env.ts`; document new ones in `apps/web/.env.example` or the relevant `wrangler.jsonc`.
- Every DB schema change must also update `packages/db/src/schema.ts` and the relevant `docs/*.md`.
- Logs are structured JSON; never log tokens, passwords, signed URLs, full IPs or unnecessary filenames.
