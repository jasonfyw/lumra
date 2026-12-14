import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RATE_CARD_V1 } from '@lumra/config';
import { DEADLINES } from './deadline';
import worker, {
  DELETION_SWEEP_CRON,
  OUTBOX_RELAY_CRON,
  RELAY_KICK_PATH,
  STORAGE_ACCRUAL_CRON,
  ARCHIVE_SWEEP_CRON,
  createWorker,
  handlers,
  jobDeadlineMs,
  retryDelaySeconds,
  timeoutRetryDelaySeconds,
  sentryOptions,
  type Env,
  type JobHandler,
} from './index';
import * as Sentry from '@sentry/cloudflare';
import { RetryLaterError } from './handlers/archive-build';
import { ProcessorBusyError } from './processor-client';
import type { Services } from './services';

function fakeMessage(body: unknown, attempts = 1) {
  return { id: 'm1', body, attempts, timestamp: new Date(), ack: vi.fn(), retry: vi.fn() };
}

function batchOf(...messages: ReturnType<typeof fakeMessage>[]) {
  return {
    queue: 'lumra-jobs-dev',
    messages,
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<unknown>;
}

vi.mock('@sentry/cloudflare', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  captureException: vi.fn(),
}));

const ctx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
  props: {},
} as unknown as ExecutionContext;
const env = {} as Env;
let lines: string[] = [];
const events = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

beforeEach(() => {
  lines = [];
  const push = (line: unknown) => void lines.push(String(line));
  vi.spyOn(console, 'error').mockImplementation(push);
  vi.spyOn(console, 'warn').mockImplementation(push);
  vi.spyOn(console, 'info').mockImplementation(push);
});
afterEach(() => vi.restoreAllMocks());

async function withHandler(
  type: keyof typeof handlers,
  handler: JobHandler,
  fn: () => Promise<void>,
) {
  const previous = handlers[type];
  handlers[type] = handler;
  try {
    await fn();
  } finally {
    if (previous) handlers[type] = previous;
    else delete handlers[type];
  }
}

function fakeServices(claimBatches: number) {
  let remaining = claimBatches;
  const outbox = {
    claim: vi.fn(async () =>
      remaining-- > 0
        ? [
            {
              id: `row-${remaining}`,
              eventName: 'media.uploaded',
              aggregateId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
              payload: { mediaId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' },
              dedupeKey: null,
              attemptCount: 0,
            },
          ]
        : [],
    ),
    markPublished: vi.fn(async () => {}),
    markFailed: vi.fn(async () => {}),
  };
  const close = vi.fn(async () => {});
  // Billing state with nothing to do (no past-due / Pro accounts).
  const billingState = {
    safeguardContexts: vi.fn(async () => []),
    recordSpendAlerts: vi.fn(async () => []),
    sweepCandidates: vi.fn(async () => []),
    applySweep: vi.fn(async () => true),
  } as unknown as ReturnType<Services['billingStateRepo']>;
  const services = {
    outboxRepo: () => outbox,
    mediaRepo: () => {
      throw new Error('unused');
    },
    processor: () => {
      throw new Error('unused');
    },
    accessStateRepo: () => {
      throw new Error('unused');
    },
    accountContactRepo: () => {
      throw new Error('unused');
    },
    archiveRepo: () => {
      throw new Error('unused');
    },
    billingRepo: () => {
      throw new Error('unused');
    },
    billingStateRepo: () => billingState,
    meterExportRepo: () => {
      throw new Error('unused');
    },
    deletionRepo: () => {
      throw new Error('unused');
    },
    close,
  } as Services;
  return { services, outbox, close };
}

describe('queue consumer', () => {
  it('registers the media.uploaded handler (T12)', () => {
    expect(handlers['media.uploaded']).toBeTypeOf('function');
  });

  it('registers email.send (T33) so notices are acked, not dropped as unhandled', () => {
    expect(handlers['email.send']).toBeTypeOf('function');
  });

  it('registers archive.build (T24) with the long archive deadline', () => {
    expect(handlers['archive.build']).toBeTypeOf('function');
    expect(jobDeadlineMs('archive.build')).toBe(DEADLINES.archiveJobMs);
    expect(jobDeadlineMs('media.uploaded')).toBe(DEADLINES.jobMs);
    expect(DEADLINES.archiveJobMs).toBeLessThan(15 * 60_000);
  });

  it('defers a RetryLaterError with its own delay and passes the attempt number', async () => {
    let seenAttempt = 0;
    const handler = vi.fn().mockImplementation(async (_m, { attempt }) => {
      seenAttempt = attempt;
      throw new RetryLaterError(900, 'lease held');
    });
    const msg = fakeMessage({
      type: 'archive.build',
      jobId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      traceId: 'req-1',
      dedupeKey: 'archive.build:9a8b7c6d',
    });
    await withHandler('archive.build', handler, () => worker.queue(batchOf(msg), env, ctx));
    expect(seenAttempt).toBe(msg.attempts);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 900 });
    expect(msg.ack).not.toHaveBeenCalled();
  });

  it('re-queues a busy processor after a short jittered delay without alerting Sentry', async () => {
    const mediaId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    const galleryId = '0b6f3c2e-8a51-4c1e-9d7a-2f4b5c6d7e8f';
    const originalKey = `originals/owner-123456/${galleryId}/${mediaId}/source`;
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x0b, 0xb8, 0x0f, 0xa0, 0x03, 0x01, 0x22, 0x00,
      0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
    ]);
    const markFailed = vi.fn(async () => true);
    const { services } = fakeServices(0);
    services.mediaRepo = (() => ({
      getForProcessing: async () => ({
        id: mediaId,
        galleryId,
        status: 'uploaded',
        mime: 'image/jpeg',
        byteSize: jpeg.length,
        originalKey,
        checksumSha256: null,
        deleted: false,
      }),
      markProcessing: async () => true,
      markFailed,
      complete: vi.fn(),
    })) as unknown as Services['mediaRepo'];
    services.processor = (() => ({
      process: async () => {
        throw new ProcessorBusyError('processor 503 processor_busy');
      },
    })) as unknown as Services['processor'];
    const originals = {
      get: async () => ({
        size: jpeg.length,
        body: new Blob([jpeg]).stream(),
        arrayBuffer: async () => jpeg.buffer,
      }),
    };
    const w = createWorker({ createServices: () => services });
    const msg = fakeMessage({
      type: 'media.uploaded',
      mediaId,
      traceId: 'req-1',
      dedupeKey: `media.uploaded:${mediaId}`,
    });
    await w.queue(batchOf(msg), { ORIGINALS: originals, DERIVATIVES: {} } as unknown as Env, ctx);
    expect(msg.retry).toHaveBeenCalledOnce();
    const { delaySeconds } = msg.retry.mock.calls[0]![0] as { delaySeconds: number };
    expect(delaySeconds).toBeGreaterThanOrEqual(2);
    expect(delaySeconds).toBeLessThanOrEqual(6);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('acks poison messages instead of retrying forever', async () => {
    const msg = fakeMessage({ type: 'nope' });
    await worker.queue(batchOf(msg), env, ctx);
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(events().find((e) => e.msg === 'invalid queue message')).toMatchObject({
      level: 'error',
      service: 'worker',
    });
  });

  it('dispatches valid messages to the registered handler with a trace-bound logger', async () => {
    const handler = vi.fn().mockImplementation(async (_m, { log }) => log.info('processing'));
    const msg = fakeMessage({
      type: 'media.uploaded',
      mediaId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      traceId: 'req-1',
      dedupeKey: 'media.uploaded:9a8b7c6d',
    });
    await withHandler('media.uploaded', handler, () => worker.queue(batchOf(msg), env, ctx));
    expect(handler).toHaveBeenCalledOnce();
    expect(msg.ack).toHaveBeenCalled();
    expect(events().find((e) => e.msg === 'processing')).toMatchObject({
      traceId: 'req-1',
      type: 'media.uploaded',
    });
  });

  it('retries with backoff when a handler throws, logging the traceId without secrets', async () => {
    const msg = fakeMessage({
      type: 'gallery.delete',
      galleryId: '0b6f3c2e-8a51-4c1e-9d7a-2f4b5c6d7e8f',
      traceId: 'req-2',
      dedupeKey: 'gallery.delete:0b6f',
    });
    await withHandler(
      'gallery.delete',
      vi
        .fn()
        .mockRejectedValue(
          new Error('db auth failed: postgres://svc:hunter2@db.internal/postgres'),
        ),
      () => worker.queue(batchOf(msg), env, ctx),
    );
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 20 });
    const failed = events().find((e) => e.msg === 'job failed');
    expect(failed).toMatchObject({
      level: 'error',
      traceId: 'req-2',
      type: 'gallery.delete',
      attempt: 1,
    });
    expect(lines.join('\n')).not.toContain('hunter2');
    expect(retryDelaySeconds(3)).toBe(80);
    expect(retryDelaySeconds(10)).toBe(900);
  });

  it('registers the deletion handlers (T13)', () => {
    expect(handlers['media.delete']).toBeTypeOf('function');
    expect(handlers['gallery.delete']).toBeTypeOf('function');
  });

  it('purges a media.delete message end to end and acks it', async () => {
    const mediaId = '0b6f3c2e-8a51-4c1e-9d7a-2f4b5c6d7e8f';
    const galleryId = '1c7f4d3f-9b62-4d2f-8e8b-3a5c6d7e8f90';
    const repo = {
      getMediaForPurge: vi.fn(async () => [
        {
          id: mediaId,
          galleryId,
          status: 'deleting',
          originalKey: `originals/owner-12345678/${galleryId}/${mediaId}/source`,
          mediaDeleted: true,
          galleryDeleted: false,
          variantKeys: [`derivatives/${galleryId}/${mediaId}/w640q80.webp`],
        },
      ]),
      markMediaDeleted: vi.fn(async (ids: string[]) => ids),
    };
    const { services } = fakeServices(0);
    services.deletionRepo = () => repo as unknown as ReturnType<Services['deletionRepo']>;
    const originals = { delete: vi.fn(async () => {}) };
    const derivatives = { delete: vi.fn(async () => {}) };
    const w = createWorker({ createServices: () => services });
    const msg = fakeMessage({
      type: 'media.delete',
      mediaId,
      traceId: 'req-9',
      dedupeKey: `media.delete:${mediaId}`,
    });
    await w.queue(
      batchOf(msg),
      { ORIGINALS: originals, DERIVATIVES: derivatives, ARCHIVES: {} } as unknown as Env,
      ctx,
    );
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(originals.delete).toHaveBeenCalledWith([
      `originals/owner-12345678/${galleryId}/${mediaId}/source`,
    ]);
    expect(derivatives.delete).toHaveBeenCalledOnce();
    expect(repo.markMediaDeleted).toHaveBeenCalledWith([mediaId]);
    const finished = events().find((e) => e.msg === 'media purge finished');
    expect(finished).toMatchObject({ mediaId, purged: 1, objectKeys: 2 });
    // Logs carry ids and counts only, never object keys.
    expect(lines.join('\n')).not.toContain('originals/');
  });

  it('acks (drops) valid messages with no registered handler instead of retrying into the DLQ', async () => {
    const msg = fakeMessage({
      type: 'guest.expire',
      guestSessionId: '0b6f3c2e-8a51-4c1e-9d7a-2f4b5c6d7e8f',
      traceId: 'req-3',
      dedupeKey: 'guest.expire:0b6f',
    });
    expect(handlers['guest.expire']).toBeUndefined();
    await worker.queue(batchOf(msg), env, ctx);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(events().find((e) => e.msg === 'no handler registered; message dropped')).toMatchObject({
      level: 'error',
      traceId: 'req-3',
      type: 'guest.expire',
      dedupeKey: 'guest.expire:0b6f',
    });
  });
});

describe('health', () => {
  it('serves a sanitized /health and nothing else', async () => {
    const res = await worker.fetch(
      new Request('https://worker.test/health', { headers: { 'x-request-id': 'probe-1' } }),
      { ...env, COMMIT_SHA: 'abcdef1234567890' },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('probe-1');
    expect(await res.json()).toEqual({ status: 'ok', service: 'worker', commit: 'abcdef123456' });

    const other = await worker.fetch(new Request('https://worker.test/admin'), env, ctx);
    expect(other.status).toBe(404);
  });
});

describe('sentry', () => {
  it('stays uninitialised without a DSN', () => {
    expect(sentryOptions(env)).toBeUndefined();
  });

  it('enables scrubbing options when a DSN is set', () => {
    const options = sentryOptions({
      ...env,
      SENTRY_DSN: 'https://k@o1.ingest.sentry.io/1',
      COMMIT_SHA: 'abc1234',
    });
    expect(options).toMatchObject({ enabled: true, sendDefaultPii: false, release: 'abc1234' });
    expect(typeof options?.beforeSend).toBe('function');
  });
});

describe('scheduled outbox relay', () => {
  it('relays the outbox for the relay cron, polling until the window closes', async () => {
    const { services, close } = fakeServices(2);
    let clock = 0;
    const sendBatch = vi.fn(async () => {});
    const w = createWorker({
      createServices: () => services,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    await w.scheduled(
      { cron: OUTBOX_RELAY_CRON } as ScheduledController,
      {
        JOBS: { sendBatch },
      } as unknown as Env,
    );
    expect(sendBatch).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalled();
    expect(clock).toBeGreaterThan(40_000);
  });

  it('runs the storage accrual for its hourly cron (T27) and closes the pool', async () => {
    const { services, outbox, close } = fakeServices(0);
    const repo = {
      storageAccrualCandidates: vi.fn(async () => []),
      storageByteSecondsToDate: vi.fn(),
      commitStorageAccrual: vi.fn(),
      plans: { getCurrent: vi.fn(async () => RATE_CARD_V1.free) },
    };
    services.billingRepo = () => repo as unknown as ReturnType<Services['billingRepo']>;
    const w = createWorker({ createServices: () => services });
    await w.scheduled({ cron: STORAGE_ACCRUAL_CRON } as ScheduledController, {} as Env);
    expect(repo.storageAccrualCandidates).toHaveBeenCalledTimes(1);
    expect(outbox.claim).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(events().some((e) => e.msg === 'storage accrual finished')).toBe(true);
    expect(events().some((e) => e.msg === 'billing sweep finished')).toBe(true);
  });

  it('runs the deletion sweep on its */15 cron (T13) and closes the pool', async () => {
    const { services, outbox, close } = fakeServices(1);
    const repo = {
      expireGuestDrafts: vi.fn(async () => []),
      listStuckGalleries: vi.fn(async () => []),
      listStuckMedia: vi.fn(async () => []),
    };
    services.deletionRepo = () => repo as unknown as ReturnType<Services['deletionRepo']>;
    services.archiveRepo = () =>
      ({
        expireDue: vi.fn(async () => []),
        failStalled: vi.fn(async () => 0),
      }) as unknown as ReturnType<Services['archiveRepo']>;
    const requeueStuck = vi.fn(async () => ({ requeued: 2, failed: 1 }));
    services.mediaRepo = () => ({ requeueStuck }) as unknown as ReturnType<Services['mediaRepo']>;
    const w = createWorker({
      createServices: () => services,
      now: () => Date.parse('2026-11-11T12:00:00Z'),
    });
    expect(DELETION_SWEEP_CRON).toBe('*/15 * * * *');
    const bucket = { delete: vi.fn(), list: vi.fn() };
    await w.scheduled(
      { cron: DELETION_SWEEP_CRON } as ScheduledController,
      {
        ORIGINALS: bucket,
        DERIVATIVES: bucket,
        ARCHIVES: bucket,
      } as unknown as Env,
    );
    // Guest drafts expired (FR-A03) before the deletion sweep on the same tick.
    expect(repo.expireGuestDrafts).toHaveBeenCalledWith(new Date('2026-11-11T12:00:00Z'), 100);
    expect(events().some((e) => e.msg === 'guest draft sweep finished')).toBe(true);
    expect(repo.listStuckGalleries).toHaveBeenCalledWith(new Date('2026-11-11T11:00:00Z'), 10);
    expect(repo.listStuckMedia).toHaveBeenCalledOnce();
    expect(outbox.claim).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(events().find((e) => e.msg === 'deletion sweep finished')).toMatchObject({
      galleries: 0,
      purged: 0,
    });
    // Media whose queue message was lost is re-enqueued on the same tick (T13).
    expect(requeueStuck).toHaveBeenCalledWith({
      staleBefore: new Date('2026-11-11T11:30:00Z'),
      maxRequeues: 5,
      limit: 200,
    });
    expect(events().find((e) => e.msg === 'media reconcile finished')).toMatchObject({
      requeued: 2,
      failed: 1,
    });
  });

  it('runs the archive sweep on the same 15-minute tick (T25), even if the deletion sweep fails', async () => {
    const { services, outbox, close } = fakeServices(1);
    const repo = { expireDue: vi.fn(async () => []), failStalled: vi.fn(async () => 0) };
    services.archiveRepo = () => repo as unknown as ReturnType<Services['archiveRepo']>;
    services.mediaRepo = () =>
      ({ requeueStuck: vi.fn(async () => ({ requeued: 0, failed: 0 })) }) as unknown as ReturnType<
        Services['mediaRepo']
      >;
    services.deletionRepo = () =>
      ({
        expireGuestDrafts: vi.fn(async () => []),
        listStuckGalleries: vi.fn(async () => {
          throw new Error('db down');
        }),
        listStuckMedia: vi.fn(async () => []),
      }) as unknown as ReturnType<Services['deletionRepo']>;
    const w = createWorker({ createServices: () => services });
    expect(ARCHIVE_SWEEP_CRON).toBe(DELETION_SWEEP_CRON);
    const bucket = { delete: vi.fn(), list: vi.fn() };
    await expect(
      w.scheduled(
        { cron: ARCHIVE_SWEEP_CRON } as ScheduledController,
        { ORIGINALS: bucket, DERIVATIVES: bucket, ARCHIVES: bucket } as unknown as Env,
      ),
    ).rejects.toThrow('db down');
    expect(events().some((e) => e.msg === 'deletion sweep failed')).toBe(true);
    expect(repo.expireDue).toHaveBeenCalledTimes(1);
    expect(repo.failStalled).toHaveBeenCalledTimes(1);
    expect(outbox.claim).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(events().some((e) => e.msg === 'archive sweep finished')).toBe(true);
  });

  it('runs the daily meter export on the nightly cron; skipped without a Stripe key (T31)', async () => {
    const { services, outbox, close } = fakeServices(1);
    const repo = { exportPeriods: vi.fn(async () => []), unsent: vi.fn(async () => []) };
    services.meterExportRepo = () => repo as unknown as ReturnType<Services['meterExportRepo']>;
    services.billingRepo = () =>
      ({ plans: { getRates: vi.fn() } }) as unknown as ReturnType<Services['billingRepo']>;
    const w = createWorker({ createServices: () => services });
    await w.scheduled({ cron: '17 3 * * *' } as ScheduledController, {} as Env);
    expect(outbox.claim).not.toHaveBeenCalled();
    expect(repo.exportPeriods).not.toHaveBeenCalled();
    expect(events().some((e) => e.msg === 'meter export skipped: STRIPE_SECRET_KEY not set')).toBe(
      true,
    );
    await w.scheduled(
      { cron: '17 3 * * *' } as ScheduledController,
      {
        STRIPE_SECRET_KEY: 'sk_test_x',
      } as Env,
    );
    expect(repo.exportPeriods).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalled();
  });
});

const mediaMessage = (id: string, n: number) =>
  ({
    ...fakeMessage({
      type: 'media.uploaded',
      mediaId: `9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6${n}`,
      traceId: `req-${n}`,
      dedupeKey: `media.uploaded:${n}`,
    }),
    id,
  }) as ReturnType<typeof fakeMessage>;

describe('concurrent batches', () => {
  it('runs jobs concurrently with distinct processor slots and acks each one', async () => {
    const started: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const handler: JobHandler = async (_m, { slot }) => {
      started.push(slot);
      if (started.length === 4) release();
      await gate; // resolves only once all four jobs are in flight
    };
    const messages = [1, 2, 3, 4].map((n) => mediaMessage(`m${n}`, n));
    const { services, close } = fakeServices(0);
    const w = createWorker({ createServices: () => services, random: () => 0.5 });
    await withHandler('media.uploaded', handler, () => w.queue(batchOf(...messages), env, ctx));
    expect(new Set(started)).toEqual(new Set([0, 1, 2, 3]));
    expect(started[0]).toBe(2); // offset from `random`
    for (const m of messages) expect(m.ack).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('acks and retries messages of one batch independently', async () => {
    const handler: JobHandler = async (m) => {
      if (m.type === 'media.uploaded' && m.traceId === 'req-2') throw new Error('boom');
    };
    const ok = mediaMessage('ok', 1);
    const bad = mediaMessage('bad', 2);
    const poison = { ...fakeMessage({ type: 'nope' }), id: 'poison' };
    const { services } = fakeServices(0);
    const w = createWorker({ createServices: () => services });
    await withHandler('media.uploaded', handler, () => w.queue(batchOf(ok, bad, poison), env, ctx));
    expect(ok.ack).toHaveBeenCalledOnce();
    expect(bad.retry).toHaveBeenCalledWith({ delaySeconds: 20 });
    expect(bad.ack).not.toHaveBeenCalled();
    expect(poison.ack).toHaveBeenCalledOnce();
  });
});

describe('job deadlines', () => {
  afterEach(() => vi.useRealTimers());

  it('uses short retry delays after a timeout', () => {
    expect([1, 2, 3, 4, 5, 9].map(timeoutRetryDelaySeconds)).toEqual([5, 15, 60, 180, 600, 600]);
  });

  it('retries a hung job after the job deadline with a short delay and logs a warning', async () => {
    vi.useFakeTimers();
    const hung: JobHandler = () => new Promise(() => {});
    const msg = mediaMessage('hung', 1);
    const { services } = fakeServices(0);
    const w = createWorker({ createServices: () => services });
    const done = withHandler('media.uploaded', hung, () => w.queue(batchOf(msg), env, ctx));
    await vi.advanceTimersByTimeAsync(DEADLINES.jobMs + 10);
    await done;
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 5 });
    expect(msg.ack).not.toHaveBeenCalled();
    expect(events().find((e) => e.msg === 'deadline exceeded')).toMatchObject({
      level: 'warn',
      step: 'job media.uploaded',
      retryInSeconds: 5,
    });
  });

  it('bounds each repository call, so a hung DB step fails the job early', async () => {
    vi.useFakeTimers();
    const msg = mediaMessage('db', 1);
    msg.attempts = 2;
    const { services } = fakeServices(0);
    services.mediaRepo = () =>
      ({ getForProcessing: () => new Promise(() => {}) }) as unknown as ReturnType<
        Services['mediaRepo']
      >;
    services.processor = () => ({ process: vi.fn() });
    const w = createWorker({ createServices: () => services });
    const r2 = { ORIGINALS: {}, DERIVATIVES: {} } as unknown as Env;
    const done = w.queue(batchOf(msg), { ...env, ...r2 }, ctx);
    await vi.advanceTimersByTimeAsync(DEADLINES.dbStepMs + 10);
    await done;
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 15 });
    expect(events().find((e) => e.msg === 'deadline exceeded')).toMatchObject({
      step: 'db.getForProcessing',
    });
  });
});

describe('relay kick endpoint', () => {
  const SECRET = 'kick-secret-0123456789abcdef0123456789abcdef';
  function kick(headers: Record<string, string> = {}, method = 'POST') {
    return new Request(`https://worker.test${RELAY_KICK_PATH}`, { method, headers });
  }
  function kickCtx() {
    const pending: Promise<unknown>[] = [];
    const c = {
      waitUntil: vi.fn((p: Promise<unknown>) => void pending.push(p)),
      passThroughOnException: vi.fn(),
      props: {},
    } as unknown as ExecutionContext;
    return { c, settle: () => Promise.all(pending) };
  }

  it('fails closed with 503 when no secret is configured', async () => {
    const { services, outbox } = fakeServices(1);
    const w = createWorker({ createServices: () => services });
    const res = await w.fetch(kick({ authorization: `Bearer ${SECRET}` }), env, ctx);
    expect(res.status).toBe(503);
    expect(outbox.claim).not.toHaveBeenCalled();
  });

  it('rejects missing or wrong bearer tokens with 401', async () => {
    const { services, outbox } = fakeServices(1);
    const w = createWorker({ createServices: () => services });
    const e = { ...env, WORKER_KICK_SECRET: SECRET } as Env;
    for (const headers of [
      {} as Record<string, string>,
      { authorization: 'Bearer wrong' },
      { authorization: `Basic ${SECRET}` },
      { authorization: `Bearer ${SECRET}x` },
    ]) {
      const res = await w.fetch(kick(headers), e, ctx);
      expect(res.status).toBe(401);
    }
    expect(outbox.claim).not.toHaveBeenCalled();
    expect((await w.fetch(kick({}, 'GET'), e, ctx)).status).toBe(405);
  });

  it('accepts a valid kick with 202 and runs one bounded relay pass in waitUntil', async () => {
    const { services, outbox, close } = fakeServices(1);
    const sendBatch = vi.fn(async () => {});
    const w = createWorker({ createServices: () => services });
    const e = { ...env, WORKER_KICK_SECRET: SECRET, JOBS: { sendBatch } } as unknown as Env;
    const { c, settle } = kickCtx();
    const res = await w.fetch(kick({ authorization: `Bearer ${SECRET}` }), e, c);
    expect(res.status).toBe(202);
    await settle();
    expect(sendBatch).toHaveBeenCalledOnce();
    expect(outbox.markPublished).toHaveBeenCalledWith(['row-0']);
    expect(close).toHaveBeenCalled();
    expect(events().find((ev) => ev.msg === 'relay pass')).toMatchObject({
      source: 'kick',
      claimed: 1,
      published: 1,
    });
  });

  it('ignores a kick while a pass is already running in this isolate', async () => {
    const { services, outbox } = fakeServices(1);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sendBatch = vi.fn(() => gate);
    const w = createWorker({ createServices: () => services });
    const e = { ...env, WORKER_KICK_SECRET: SECRET, JOBS: { sendBatch } } as unknown as Env;
    const { c, settle } = kickCtx();
    const auth = { authorization: `Bearer ${SECRET}` };
    expect((await w.fetch(kick(auth), e, c)).status).toBe(202);
    const second = await w.fetch(kick(auth), e, c);
    expect(second.status).toBe(202);
    expect(await second.json()).toEqual({ status: 'already_running' });
    release();
    await settle();
    expect(outbox.claim).toHaveBeenCalledOnce(); // only the first kick ran a pass
  });
});
