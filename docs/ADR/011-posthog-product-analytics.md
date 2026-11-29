# 011. PostHog product analytics for creators, minimal telemetry

Status: Accepted · Date: 2026-11-29 · Task: FR-N02 follow-up (product analytics)

## Context

The owner wants product analytics to understand how creators use Lumra. The PRD's analytics
scope (§5.5, FR-N02) is first-party gallery view/download counts, says to "avoid third-party
invasive tracking", and the risk register (§16) asks for minimal telemetry because photos can
contain sensitive personal data. CLAUDE.md also forbids logging signed URLs. The editor renders
private photos through short-lived signed media-gateway URLs, so anything that records the DOM
or clicked elements would send those URLs to a third party.

## Decision

- Add `posthog-js` in the browser only, configured once in `apps/web/src/lib/posthog.ts` and
  initialised from `instrumentation-client.ts`. It is a no-op unless both
  `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN` and `NEXT_PUBLIC_POSTHOG_HOST` are set.
- Capture only **explicit, named creator events** (gallery created/published/deleted, link
  copied, billing checkout started, …), pageviews and client exceptions.
- **Off:** autocapture, heatmaps, dead-click capture and session replay (signed URLs and photo
  filenames would leak).
- **Viewers are not tracked:** a `before_send` hook drops every event on `/g/…` and `/archive/…`.
- **Identity:** `identify` with the opaque Supabase user id only, never email;
  `person_profiles: 'identified_only'`; `reset()` on sign-out.
- No server-side PostHog. The first-party analytics in FR-N02 remain the source of truth for
  gallery view/download counts.

## Consequences

- Creator funnels are measurable without changing the first-party analytics or any contract.
- The privacy notice must disclose PostHog as an analytics processor before launch.
- Enabling replay, autocapture or viewer tracking later needs a new ADR that addresses signed
  URLs and viewer consent.
- Regression test: `apps/web/src/lib/posthog.test.ts`.

## Alternatives considered

- **The wizard's defaults** (autocapture, email on identify, OTLP server logs): rejected as
  invasive. The server log export also added up to 2 s to gallery creation.
- **First-party only:** better privacy, but the owner asked for PostHog's tooling.
