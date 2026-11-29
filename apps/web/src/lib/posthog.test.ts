import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaptureResult } from 'posthog-js';

const init = vi.fn();
const identify = vi.fn();
const capture = vi.fn();
vi.mock('posthog-js', () => ({ default: { init, identify, capture, reset: vi.fn() } }));

async function load(env: { token?: string; host?: string }) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN', env.token ?? '');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', env.host ?? '');
  return import('./posthog');
}

const event = (url: string) =>
  ({ uuid: 'u', event: '$pageview', properties: { $current_url: url } }) as CaptureResult;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('posthog (ADR-011)', () => {
  it('is a no-op without both public env values', async () => {
    const ph = await load({ token: 'phc_test' });
    ph.initPostHog();
    ph.capturePostHogEvent('gallery_created');
    ph.identifyPostHogUser('user-1');
    expect(init).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
  });

  it('initialises with minimal-telemetry options', async () => {
    const ph = await load({ token: 'phc_test', host: 'https://us.i.posthog.com' });
    ph.initPostHog();
    expect(init).toHaveBeenCalledWith(
      'phc_test',
      expect.objectContaining({
        api_host: 'https://us.i.posthog.com',
        autocapture: false,
        capture_heatmaps: false,
        capture_dead_clicks: false,
        disable_session_recording: true,
        person_profiles: 'identified_only',
      }),
    );
  });

  it('identifies by opaque user id only, never email', async () => {
    const ph = await load({ token: 'phc_test', host: 'https://us.i.posthog.com' });
    ph.identifyPostHogUser('user-1');
    expect(identify).toHaveBeenCalledWith('user-1');
  });

  it('drops events from public viewer pages and keeps creator pages', async () => {
    const { beforeSend } = await load({ token: 'phc_test', host: 'https://us.i.posthog.com' });
    expect(beforeSend(event('https://lumra.photos/g/abc123'))).toBeNull();
    expect(beforeSend(event('https://lumra.photos/archive/job-1'))).toBeNull();
    expect(beforeSend(event('https://lumra.photos/dashboard'))).not.toBeNull();
    expect(beforeSend(event('https://lumra.photos/new'))).not.toBeNull();
    expect(beforeSend(null)).toBeNull();
  });
});
