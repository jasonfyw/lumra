'use client';

import posthog, { type CaptureResult, type PostHogConfig } from 'posthog-js';

/**
 * Product analytics for creators (ADR-011). PostHog only runs when both public env values are
 * set, and it is configured for minimal telemetry (PRD §5.5, §16 privacy):
 * - no autocapture, heatmaps, dead-click capture or session replay: the editor renders private
 *   photos through short-lived signed media URLs, which must never reach a third party;
 * - nothing from public viewer pages (`/g/…`, `/archive/…`): gallery visitors are not tracked;
 * - users are identified by their opaque user id only, never by email.
 */
const token = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
const host = process.env.NEXT_PUBLIC_POSTHOG_HOST;

export const posthogEnabled = Boolean(token && host);

/** Path prefixes rendered for gallery visitors rather than creators. */
const VIEWER_PATH_PREFIXES = ['/g/', '/archive/'];

export function isViewerPath(pathname: string): boolean {
  return VIEWER_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function pathnameOf(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

/** Drops every event captured while on a viewer page (including SPA navigations into one). */
export function beforeSend(event: CaptureResult | null): CaptureResult | null {
  if (!event) return null;
  const pathname =
    pathnameOf(event.properties?.$current_url) ??
    (typeof window === 'undefined' ? null : window.location.pathname);
  if (pathname && isViewerPath(pathname)) return null;
  return event;
}

export const posthogOptions: Partial<PostHogConfig> = {
  api_host: host,
  defaults: '2025-05-24',
  person_profiles: 'identified_only',
  autocapture: false,
  capture_heatmaps: false,
  capture_dead_clicks: false,
  disable_session_recording: true,
  capture_exceptions: true,
  before_send: beforeSend,
  debug: process.env.NODE_ENV === 'development',
};

export function initPostHog() {
  if (!posthogEnabled || !token) return;
  posthog.init(token, posthogOptions);
}

export function capturePostHogEvent(event: string, properties?: Record<string, unknown>) {
  if (!posthogEnabled) return;
  posthog.capture(event, properties);
}

export function capturePostHogException(error: unknown) {
  if (!posthogEnabled) return;
  posthog.captureException(error);
}

export function identifyPostHogUser(userId: string) {
  if (!posthogEnabled) return;
  posthog.identify(userId);
}

export function resetPostHogUser() {
  if (!posthogEnabled) return;
  posthog.reset();
}
