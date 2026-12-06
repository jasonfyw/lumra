/**
 * Media gateway behaviour, including the in-scope PRD §11 security-matrix rows:
 * guessed key, expired/forged token, password change (access_version bump), deletion
 * mid-session, expired gallery, and fail-closed access state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mediaTokenKeyringSchema } from '@lumra/config';
import type { GalleryAccessState } from '@lumra/contracts';
import { archivePartKey, derivativeKey, originalKey } from '@lumra/media';
import { signMediaToken, type MediaTokenInput } from '@lumra/tokens';
import worker, { sentryOptions, type Env } from './index';
import { EDGE_CACHE_ORIGIN, EDGE_CACHE_TTL_SECONDS } from './edge-cache';
import { FakeCache, FakeExecutionContext, FakeKv, FakeR2Bucket } from './test-fakes';

const SECRET = 's'.repeat(48);
const KEYRING = mediaTokenKeyringSchema.parse(`k1:${SECRET}`);
const APP = 'https://lumra.vercel.app';
const GALLERY = '0b6f3c1e-8d0a-4a51-9a39-1f4f2a9d7e10';
const MEDIA = '5c7d1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const OWNER = 'owner-1234abcd';
const JOB = '1a2b3c4d-5e6f-4a7b-9c8d-0e1f2a3b4c5d';
const PART = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';

const PREVIEW_BYTES = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));
const ORIGINAL_BYTES = new Uint8Array(Array.from({ length: 1000 }, (_, i) => i % 251));
const ARCHIVE_BYTES = new Uint8Array(Array.from({ length: 64 }, (_, i) => 255 - i));

const previewClaims: MediaTokenInput = {
  action: 'preview',
  gallery_id: GALLERY,
  media_id: MEDIA,
  variant: 'w640',
  variant_hash: 'w640v1',
  access_version: 1,
};
const originalClaims: MediaTokenInput = {
  action: 'original',
  gallery_id: GALLERY,
  media_id: MEDIA,
  variant: 'original',
  owner_ref: OWNER,
  filename: 'Wedding Day 001.JPG',
  access_version: 1,
};
const archiveClaims: MediaTokenInput = {
  action: 'archive',
  gallery_id: GALLERY,
  archive_part_id: PART,
  archive_job_id: JOB,
  archive_part_no: 1,
  access_version: 1,
};

const baseState: GalleryAccessState = {
  accessVersion: 1,
  deleted: false,
  expiresAt: null,
  deliverySuspended: false,
  updatedAt: '2026-11-05T00:00:00.000Z',
};

interface Harness {
  env: Env;
  kv: FakeKv;
  originals: FakeR2Bucket;
  derivatives: FakeR2Bucket;
  archives: FakeR2Bucket;
  cache: FakeCache;
  logs: string[];
}

let h: Harness;

function setState(state: GalleryAccessState | null) {
  if (state === null) h.kv.data.delete(`gallery:${GALLERY}`);
  else h.kv.data.set(`gallery:${GALLERY}`, JSON.stringify(state));
}

beforeEach(() => {
  const kv = new FakeKv();
  const originals = new FakeR2Bucket();
  const derivatives = new FakeR2Bucket();
  const archives = new FakeR2Bucket();
  derivatives.put(derivativeKey(GALLERY, MEDIA, 'w640v1'), PREVIEW_BYTES, 'image/webp');
  originals.put(originalKey(OWNER, GALLERY, MEDIA), ORIGINAL_BYTES, 'image/jpeg');
  archives.put(archivePartKey(GALLERY, JOB, 1), ARCHIVE_BYTES, 'application/zip');
  const logs: string[] = [];
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((line: string) => void logs.push(line));
  }
  const env = {
    APP_ORIGIN: `${APP},http://localhost:3000`,
    MEDIA_TOKEN_SECRET: `k1:${SECRET}`,
    ORIGINALS: originals,
    DERIVATIVES: derivatives,
    ARCHIVES: archives,
    ACCESS_STATE: kv,
  } as unknown as Env;
  const cache = new FakeCache();
  vi.stubGlobal('caches', { default: cache });
  h = { env, kv, originals, derivatives, archives, cache, logs };
  setState(baseState);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const WORKERS_DEV = 'https://lumra-media-gateway.example.workers.dev';
const MEDIA_HOST = 'https://media.lumra.photos';

async function call(path: string, init: RequestInit = {}, origin = WORKERS_DEV) {
  const ctx = new FakeExecutionContext();
  const res = await worker.fetch(
    new Request(`${origin}${path}`, init),
    h.env,
    ctx as unknown as ExecutionContext,
  );
  await ctx.drain();
  return res;
}

const token = (claims: MediaTokenInput = previewClaims, now?: Date) =>
  signMediaToken(claims, KEYRING, now ? { now } : {});

const r2Untouched = () =>
  expect([...h.originals.calls, ...h.derivatives.calls, ...h.archives.calls]).toEqual([]);

async function expectGenericFailure(res: Response, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(['Unauthorized', 'Forbidden', 'Not Found', 'Service Unavailable']).toContain(
    await res.text(),
  );
}

describe('routing', () => {
  it('reports health', async () => {
    expect((await call('/health')).status).toBe(200);
  });

  it('404s outside /m/ and rejects mutating methods', async () => {
    expect((await call('/originals/x')).status).toBe(404);
    const put = await call(`/m/${await token()}`, { method: 'PUT' });
    expect(put.status).toBe(405);
    expect(put.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
  });

  it('fails closed (503) when misconfigured', async () => {
    h.env = { ...h.env, MEDIA_TOKEN_SECRET: '' } as Env;
    const res = await call(`/m/${await token()}`);
    await expectGenericFailure(res, 503);
    r2Untouched();
  });

  it('answers CORS preflight only for app origins', async () => {
    const ok = await call(`/m/${await token()}`, {
      method: 'OPTIONS',
      headers: { Origin: APP, 'Access-Control-Request-Headers': 'range' },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(APP);
    expect(ok.headers.get('Access-Control-Allow-Headers')).toContain('Range');
    const evil = await call(`/m/${await token()}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(evil.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('PRD §11: token authorization', () => {
  it('guessed R2 key / missing token → 401 without touching R2', async () => {
    for (const path of [
      `/m/${originalKey(OWNER, GALLERY, MEDIA)}`,
      `/m/${derivativeKey(GALLERY, MEDIA, 'w640v1')}`,
      '/m/',
      '/m/not-a-token',
    ]) {
      await expectGenericFailure(await call(path), 401);
    }
    r2Untouched();
  });

  it('expired token → 401, no bytes', async () => {
    const stale = await token(previewClaims, new Date(Date.now() - 10 * 60 * 1000));
    await expectGenericFailure(await call(`/m/${stale}`), 401);
    r2Untouched();
  });

  it('tampered token → 401', async () => {
    const [header, payload, sig] = (await token()).split('.') as [string, string, string];
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    const evil = btoa(
      JSON.stringify({ ...claims, media_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    await expectGenericFailure(await call(`/m/${header}.${evil}.${sig}`), 401);
    r2Untouched();
  });

  it('token from an unknown key → 401', async () => {
    const foreign = await signMediaToken(
      previewClaims,
      mediaTokenKeyringSchema.parse(`k1:${'x'.repeat(48)}`),
    );
    await expectGenericFailure(await call(`/m/${foreign}`), 401);
  });

  it('never logs the token', async () => {
    const t = await token();
    await call(`/m/${t}`);
    await call(`/m/${t.slice(0, -3)}abc`);
    expect(h.logs.join('\n')).not.toContain(t.split('.')[2]);
  });
});

describe('PRD §11: gallery access state', () => {
  it('password change (access_version bump) → 403 within the 5 s memo window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    const t = await token();
    expect((await call(`/m/${t}`)).status).toBe(200);

    setState({ ...baseState, accessVersion: 2 });
    // Documented staleness bound: the isolate memo may serve the old state for < 5 s ...
    vi.setSystemTime(new Date('2026-11-05T12:00:04.900Z'));
    expect((await call(`/m/${t}`)).status).toBe(200);
    // ... and never longer.
    vi.setSystemTime(new Date('2026-11-05T12:00:05Z'));
    await expectGenericFailure(await call(`/m/${t}`), 403);
  });

  it('gallery deleted mid-session → 404 on new requests', async () => {
    const t = await token(originalClaims);
    expect((await call(`/m/${t}`, { headers: { Range: 'bytes=0-99' } })).status).toBe(206);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    setState({ ...baseState, deleted: true });
    await expectGenericFailure(await call(`/m/${t}`, { headers: { Range: 'bytes=100-199' } }), 404);
  });

  it('missing access state (just published, KV not yet visible here) → served', async () => {
    // Regression: recipients saw blank photos for 1–2 min after publishing. Tokens are minted
    // only after Postgres says the gallery is published; KV only mirrors restrictions and its
    // "no document" answer is cached per location for ~60 s (KV negative caching).
    setState(null);
    for (const claims of [previewClaims, originalClaims, archiveClaims]) {
      expect((await call(`/m/${await token(claims)}`)).status).toBe(200);
    }
  });

  it('first publish: a negatively cached KV lookup does not blank the recipient gallery', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    // Draft: the owner's editor thumbnails read the (missing) document at this location.
    setState(null);
    const ownerThumb = await token({ ...previewClaims, scope: 'owner' } as MediaTokenInput);
    expect((await call(`/m/${ownerThumb}`)).status).toBe(200);
    // Published in Postgres; KV keeps answering "missing" here until the write propagates.
    vi.setSystemTime(Date.now() + 1_000);
    const recipient = await call(`/m/${await token()}`);
    expect(recipient.status).toBe(200);
    expect(new Uint8Array(await recipient.arrayBuffer())).toEqual(PREVIEW_BYTES);
    // Once the document is visible, restrictions apply as usual.
    setState({ ...baseState, accessVersion: 2 });
    vi.setSystemTime(Date.now() + 5_000);
    await expectGenericFailure(await call(`/m/${await token()}`), 403);
  });

  it('expired gallery → 403', async () => {
    setState({ ...baseState, expiresAt: new Date(Date.now() - 1000).toISOString() });
    await expectGenericFailure(await call(`/m/${await token()}`), 403);
    r2Untouched();
  });

  it('delivery suspended → 403', async () => {
    setState({ ...baseState, deliverySuspended: true });
    await expectGenericFailure(await call(`/m/${await token()}`), 403);
  });

  it('KV unavailable → 503 fail closed, R2 never read', async () => {
    h.kv.fail = true;
    const res = await call(`/m/${await token()}`);
    await expectGenericFailure(res, 503);
    expect(res.headers.get('Retry-After')).toBe('5');
    r2Untouched();
  });

  describe('owner-scoped previews (editor thumbnails)', () => {
    const ownerPreview: MediaTokenInput = { ...previewClaims, scope: 'owner' };

    it('draft (no access state) → served to owner previews', async () => {
      setState(null);
      const res = await call(`/m/${await token(ownerPreview)}`);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PREVIEW_BYTES);
      expect(res.headers.get('Cache-Control')).toBe('private, max-age=300');
    });

    it('expired gallery → still served to the owner, not to recipients', async () => {
      setState({ ...baseState, expiresAt: new Date(Date.now() - 1000).toISOString() });
      expect((await call(`/m/${await token(ownerPreview)}`)).status).toBe(200);
      await expectGenericFailure(await call(`/m/${await token()}`), 403);
    });

    it('deleted, revoked or suspended galleries deny owner previews too', async () => {
      setState({ ...baseState, deleted: true });
      await expectGenericFailure(await call(`/m/${await token(ownerPreview)}`), 404);
      setState({ ...baseState, accessVersion: 2 });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 5_000);
      await expectGenericFailure(await call(`/m/${await token(ownerPreview)}`), 403);
      setState({ ...baseState, deliverySuspended: true });
      vi.setSystemTime(Date.now() + 5_000);
      await expectGenericFailure(await call(`/m/${await token(ownerPreview)}`), 403);
      r2Untouched();
    });

    it('the owner scope exists only on previews: originals keep the recipient expiry rule', async () => {
      setState({ ...baseState, expiresAt: new Date(Date.now() - 1000).toISOString() });
      // `scope` is not part of the original-claims schema, so it is stripped when signing.
      const t = await token({ ...originalClaims, scope: 'owner' } as unknown as MediaTokenInput);
      await expectGenericFailure(await call(`/m/${t}`), 403);
      r2Untouched();
    });
  });

  it('corrupt access state → 503 fail closed', async () => {
    h.kv.data.set(`gallery:${GALLERY}`, '{"accessVersion":"1"}');
    await expectGenericFailure(await call(`/m/${await token()}`), 503);
    r2Untouched();
  });
});

describe('serving previews', () => {
  it('streams the derivative inline with private short-lived caching', async () => {
    const t = await token();
    const res = await call(`/m/${t}`, { headers: { Origin: APP } });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PREVIEW_BYTES);
    expect(res.headers.get('Content-Type')).toBe('image/webp');
    expect(res.headers.get('Content-Length')).toBe('100');
    expect(res.headers.get('Content-Disposition')).toBe('inline');
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=300');
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(res.headers.get('ETag')).toMatch(/^".+"$/);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(APP);
    expect(res.headers.get('Vary')).toContain('Origin');
    // Single R2 operation on the fast path.
    expect(h.derivatives.calls).toHaveLength(1);
  });

  it('does not grant CORS to other origins', async () => {
    const res = await call(`/m/${await token()}`, { headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('serves non-image derivative metadata as opaque bytes', async () => {
    h.derivatives.put(derivativeKey(GALLERY, MEDIA, 'w640v1'), PREVIEW_BYTES, 'text/html');
    const res = await call(`/m/${await token()}`);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
  });

  it('404s when the object does not exist', async () => {
    const t = await token({ ...previewClaims, variant_hash: 'missing1' } as MediaTokenInput);
    await expectGenericFailure(await call(`/m/${t}`), 404);
  });
});

describe('conditional and range requests', () => {
  it('returns 304 for a matching If-None-Match', async () => {
    const t = await token();
    const first = await call(`/m/${t}`);
    const etag = first.headers.get('ETag') as string;

    const res = await call(`/m/${t}`, { headers: { 'If-None-Match': `W/${etag}` } });
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
    expect(res.headers.get('ETag')).toBe(etag);

    const miss = await call(`/m/${t}`, { headers: { 'If-None-Match': '"other"' } });
    expect(miss.status).toBe(200);
  });

  it.each([
    ['bytes=0-9', 0, 9],
    ['bytes=990-', 990, 999],
    ['bytes=-5', 995, 999],
    ['bytes=500-5000', 500, 999],
  ])('serves %s as 206', async (range, start, end) => {
    const t = await token(originalClaims);
    const res = await call(`/m/${t}`, { headers: { Range: range } });
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe(`bytes ${start}-${end}/1000`);
    expect(res.headers.get('Content-Length')).toBe(String(end - start + 1));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BYTES.slice(start, end + 1));
  });

  it('returns 416 for an unsatisfiable range', async () => {
    const res = await call(`/m/${await token(originalClaims)}`, {
      headers: { Range: 'bytes=1000-' },
    });
    expect(res.status).toBe(416);
    expect(res.headers.get('Content-Range')).toBe('bytes */1000');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('ignores multi-range and mismatched If-Range, serving the full object', async () => {
    const t = await token(originalClaims);
    const multi = await call(`/m/${t}`, { headers: { Range: 'bytes=0-1,5-6' } });
    expect(multi.status).toBe(200);
    expect(multi.headers.get('Content-Length')).toBe('1000');
    const ifRange = await call(`/m/${t}`, {
      headers: { Range: 'bytes=0-9', 'If-Range': '"stale"' },
    });
    expect(ifRange.status).toBe(200);
  });

  it('HEAD returns headers only', async () => {
    const res = await call(`/m/${await token(originalClaims)}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Length')).toBe('1000');
    expect(await res.text()).toBe('');
  });
});

describe('downloads', () => {
  it('serves the exact original as an attachment, never cached', async () => {
    const res = await call(`/m/${await token(originalClaims)}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BYTES);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Content-Disposition')).toBe(
      `attachment; filename="Wedding Day 001.JPG"; filename*=UTF-8''Wedding%20Day%20001.JPG`,
    );
  });

  it('sanitizes hostile and non-ASCII filenames', async () => {
    const hostile = await token({
      ...originalClaims,
      filename: '../../etc/..pa"ss‮gpj.exe\r\n',
    } as MediaTokenInput);
    const res = await call(`/m/${hostile}`);
    expect(res.headers.get('Content-Disposition')).toBe(
      `attachment; filename="pa_ss_gpj.exe"; filename*=UTF-8''pa_ss_gpj.exe`,
    );

    const unicode = await token({
      ...originalClaims,
      filename: 'Été 2026 📷.heic',
    } as MediaTokenInput);
    const res2 = await call(`/m/${unicode}`);
    expect(res2.headers.get('Content-Disposition')).toBe(
      `attachment; filename="_t_ 2026 __.heic"; filename*=UTF-8''%C3%89t%C3%A9%202026%20%F0%9F%93%B7.heic`,
    );
  });

  it('serves archive parts as .zip attachments', async () => {
    const res = await call(`/m/${await token(archiveClaims)}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ARCHIVE_BYTES);
    expect(res.headers.get('Content-Disposition')).toContain(
      `attachment; filename="lumra-archive-part-1.zip"`,
    );
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });
});

describe('no delivery metering (ADR-008)', () => {
  it('serves media without a usage queue binding', async () => {
    expect('USAGE' in h.env).toBe(false);
    expect((await call(`/m/${await token()}`)).status).toBe(200);
    expect((await call(`/m/${await token(archiveClaims)}`)).status).toBe(200);
  });
});

describe('observability (T04)', () => {
  it('serves a sanitized /health: status, service and short commit only', async () => {
    const res = await call('/health');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ok', service: 'media-gateway' });
    h.env = { ...h.env, COMMIT_SHA: '0123456789abcdef' } as Env;
    expect(await (await call('/health')).json()).toEqual({
      status: 'ok',
      service: 'media-gateway',
      commit: '0123456789ab',
    });
  });

  it('echoes a valid x-request-id on every response and replaces invalid ones', async () => {
    const served = await call(`/m/${await token()}`, { headers: { 'x-request-id': 'req-gw-1' } });
    expect(served.status).toBe(200);
    expect(served.headers.get('x-request-id')).toBe('req-gw-1');
    const denied = await call('/m/not.a.token', {
      headers: { 'x-request-id': 'bad id\twith tab' },
    });
    expect(denied.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    const ray = await call('/originals/x', { headers: { 'cf-ray': '8d3f2a1b0c9e-IAD' } });
    expect(ray.headers.get('x-request-id')).toBe('8d3f2a1b0c9e-IAD');
  });

  it('logs structured JSON bound to the request ID', async () => {
    await call('/m/forged.token.value', { headers: { 'x-request-id': 'req-trace-10' } });
    const events = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(
      events.some((e) => e.requestId === 'req-trace-10' && e.service === 'media-gateway'),
    ).toBe(true);
    expect(events.every((e) => typeof e.ts === 'string' && typeof e.level === 'string')).toBe(true);
  });

  it('keeps Sentry uninitialised without a DSN', () => {
    expect(sentryOptions(h.env)).toBeUndefined();
    expect(
      sentryOptions({ ...h.env, SENTRY_DSN: 'https://k@o1.ingest.sentry.io/1' } as Env),
    ).toMatchObject({ enabled: true, sendDefaultPii: false });
  });
});

describe('edge cache (jasonfyw/lumra#83)', () => {
  const PREVIEW_KEY = derivativeKey(GALLERY, MEDIA, 'w640v1');
  const CACHE_KEY = `${EDGE_CACHE_ORIGIN}/v1/${PREVIEW_KEY}`;
  const onMedia = (path: string, init: RequestInit = {}) => call(path, init, MEDIA_HOST);
  const servedEvents = () =>
    h.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.msg === 'media served');

  async function warm() {
    const res = await onMedia(`/m/${await token()}`);
    expect(res.headers.get('X-Lumra-Cache')).toBe('MISS');
    await res.arrayBuffer();
    expect(h.cache.entries.has(CACHE_KEY)).toBe(true);
    h.cache.calls.length = 0;
    h.derivatives.calls.length = 0;
  }

  it('miss reads R2 once and stores the derivative; the next viewer is a hit without R2', async () => {
    const miss = await onMedia(`/m/${await token()}`, { headers: { Origin: APP } });
    expect(miss.status).toBe(200);
    expect(miss.headers.get('X-Lumra-Cache')).toBe('MISS');
    expect(new Uint8Array(await miss.arrayBuffer())).toEqual(PREVIEW_BYTES);
    expect(h.derivatives.calls).toEqual([`get:${PREVIEW_KEY}`]);
    expect(h.cache.calls).toEqual([`match:${CACHE_KEY}`, `put:${CACHE_KEY}`]);

    // A different viewer (different token, different origin header) shares the entry.
    const hit = await onMedia(`/m/${await token()}`, { headers: { Origin: APP } });
    expect(hit.status).toBe(200);
    expect(hit.headers.get('X-Lumra-Cache')).toBe('HIT');
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(PREVIEW_BYTES);
    expect(h.derivatives.calls).toEqual([`get:${PREVIEW_KEY}`]);
    for (const header of ['ETag', 'Last-Modified', 'Content-Type', 'Content-Length']) {
      expect(hit.headers.get(header)).toBe(miss.headers.get(header));
    }
    // The client response stays private; CORS and security headers are rebuilt per request.
    expect(hit.headers.get('Cache-Control')).toBe('private, max-age=300');
    expect(hit.headers.get('Content-Disposition')).toBe('inline');
    expect(hit.headers.get('Access-Control-Allow-Origin')).toBe(APP);
    expect(hit.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    const evil = await onMedia(`/m/${await token()}`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(evil.headers.get('X-Lumra-Cache')).toBe('HIT');
    expect(evil.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('stores a public s-maxage entry without client, CORS or token data', async () => {
    const t = await token();
    await (await onMedia(`/m/${t}`, { headers: { Origin: APP } })).arrayBuffer();
    const entry = h.cache.entries.get(CACHE_KEY);
    expect(entry).toBeDefined();
    const headers = new Headers(entry?.headers);
    expect(headers.get('Cache-Control')).toBe(
      `public, max-age=${EDGE_CACHE_TTL_SECONDS}, s-maxage=${EDGE_CACHE_TTL_SECONDS}`,
    );
    expect(EDGE_CACHE_TTL_SECONDS).toBeLessThanOrEqual(3600);
    expect(headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(headers.get('Vary')).toBeNull();
    const keys = [...h.cache.entries.keys(), ...h.cache.calls].join('\n');
    for (const part of t.split('.')) expect(keys).not.toContain(part);
    expect(keys).not.toContain('/m/');
  });

  it('answers If-None-Match from the cached ETag (304, no R2)', async () => {
    await warm();
    const etag = h.cache.entries.get(CACHE_KEY)?.headers.find(([k]) => k === 'etag')?.[1];
    const res = await onMedia(`/m/${await token()}`, { headers: { 'If-None-Match': `${etag}` } });
    expect(res.status).toBe(304);
    expect(res.headers.get('X-Lumra-Cache')).toBe('HIT');
    expect(res.headers.get('ETag')).toBe(etag);
    const other = await onMedia(`/m/${await token()}`, { headers: { 'If-None-Match': '"x"' } });
    expect(other.status).toBe(200);
    expect(other.headers.get('X-Lumra-Cache')).toBe('HIT');
    expect(h.derivatives.calls).toEqual([]);
  });

  it('bypasses the cache for originals, archives, Range and HEAD', async () => {
    await warm();
    for (const [claims, init] of [
      [originalClaims, {}],
      [originalClaims, { headers: { Range: 'bytes=0-9' } }],
      [archiveClaims, {}],
      [previewClaims, { headers: { Range: 'bytes=0-9' } }],
      [previewClaims, { method: 'HEAD' }],
    ] as const) {
      const res = await onMedia(`/m/${await token(claims)}`, init);
      expect(res.status).toBeLessThan(300);
      expect(res.headers.get('X-Lumra-Cache')).toBe('BYPASS');
    }
    const range = await onMedia(`/m/${await token()}`, { headers: { Range: 'bytes=10-19' } });
    expect(range.status).toBe(206);
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(PREVIEW_BYTES.slice(10, 20));
    expect(h.cache.calls).toEqual([]);
    expect([...h.cache.entries.keys()]).toEqual([CACHE_KEY]);
  });

  it('never consults the cache before authorization succeeds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    await warm();
    const valid = await token();
    const expired = await token(previewClaims, new Date(Date.now() - 10 * 60 * 1000));
    const forged = await signMediaToken(
      previewClaims,
      mediaTokenKeyringSchema.parse(`k1:${'x'.repeat(48)}`),
    );
    await expectGenericFailure(await onMedia(`/m/${expired}`), 401);
    await expectGenericFailure(await onMedia(`/m/${forged}`), 401);

    const denials: [GalleryAccessState | null, number][] = [
      [{ ...baseState, accessVersion: 2 }, 403], // password change / revocation
      [{ ...baseState, deleted: true }, 404], // gallery deleted (tombstone)
      [{ ...baseState, expiresAt: '2026-11-05T11:00:00.000Z' }, 403], // expired
      [{ ...baseState, deliverySuspended: true }, 403], // billing suspension
    ];
    for (const [state, status] of denials) {
      setState(state);
      vi.setSystemTime(Date.now() + 5_000); // past the access-state memo
      await expectGenericFailure(await onMedia(`/m/${valid}`), status);
    }
    h.kv.fail = true;
    vi.setSystemTime(Date.now() + 5_000);
    await expectGenericFailure(await onMedia(`/m/${valid}`), 503);

    expect(h.cache.calls).toEqual([]);
    r2Untouched();
  });

  it('bounds deleted media: cached bytes need a live token and expire with the edge TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    await warm();
    h.derivatives.objects.delete(PREVIEW_KEY); // T13 purge removed the R2 object

    // Within the TTL a token minted before the delete can still be served from this colo ...
    vi.setSystemTime(Date.now() + 60_000);
    expect((await onMedia(`/m/${await token()}`)).headers.get('X-Lumra-Cache')).toBe('HIT');
    // ... never after the entry's s-maxage: the next request misses and R2 answers 404.
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z').getTime() + EDGE_CACHE_TTL_SECONDS * 1000);
    await expectGenericFailure(await onMedia(`/m/${await token()}`), 404);
    expect(h.cache.entries.has(CACHE_KEY)).toBe(false);
  });

  it('works where the Cache API is a no-op and when it fails', async () => {
    h.cache.noop = true;
    for (let i = 0; i < 2; i++) {
      const res = await onMedia(`/m/${await token()}`);
      expect(res.headers.get('X-Lumra-Cache')).toBe('MISS');
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PREVIEW_BYTES);
    }
    h.cache.noop = false;
    h.cache.failMatch = true;
    const res = await onMedia(`/m/${await token()}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PREVIEW_BYTES);
    expect(h.logs.join('\n')).toContain('edge cache match failed');
  });

  it('skips the cache on *.workers.dev and when no Cache API exists', async () => {
    const res = await call(`/m/${await token()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Lumra-Cache')).toBe('BYPASS');
    vi.unstubAllGlobals();
    const local = await onMedia(`/m/${await token()}`);
    expect(local.headers.get('X-Lumra-Cache')).toBe('BYPASS');
    expect(new Uint8Array(await local.arrayBuffer())).toEqual(PREVIEW_BYTES);
    expect(h.cache.calls).toEqual([]);
  });

  it('logs the cache status of every served response for the hit ratio', async () => {
    await warm();
    await onMedia(`/m/${await token()}`);
    await onMedia(`/m/${await token(originalClaims)}`);
    const events = servedEvents().slice(-3);
    expect(events.map((e) => [e.action, e.status, e.cache])).toEqual([
      ['preview', 200, 'MISS'],
      ['preview', 200, 'HIT'],
      ['original', 200, 'BYPASS'],
    ]);
    expect(h.logs.join('\n')).not.toContain(PREVIEW_KEY);
  });
});
