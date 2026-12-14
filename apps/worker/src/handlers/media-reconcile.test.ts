import { describe, expect, it, vi } from 'vitest';
import { MEDIA_RECONCILE } from '@lumra/config';
import { silentLogger } from '../log';
import { reconcileStuckMedia } from './media-reconcile';

describe('reconcileStuckMedia', () => {
  it('asks the repository for media stale beyond the retry back-off', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const repo = { requeueStuck: vi.fn(async () => ({ requeued: 3, failed: 1 })) };
    const result = await reconcileStuckMedia({ repo, log: silentLogger, now: () => now });
    expect(result).toEqual({ requeued: 3, failed: 1 });
    expect(repo.requeueStuck).toHaveBeenCalledWith({
      staleBefore: new Date(now - MEDIA_RECONCILE.staleAfterMs),
      maxRequeues: MEDIA_RECONCILE.maxRequeues,
      limit: MEDIA_RECONCILE.batch,
    });
    // Longer than the longest queue back-off (15 min), so live retries are never re-enqueued.
    expect(MEDIA_RECONCILE.staleAfterMs).toBeGreaterThan(15 * 60_000);
  });
});
