import { MEDIA_RECONCILE } from '@lumra/config';
import type { MediaPipelineRepository } from '@lumra/db';
import type { Logger } from '../log';

/**
 * Stuck-media reconciler (T13, docs/RUNBOOKS.md). The `media.uploaded` queue message can be lost
 * after its outbox row was published (all retries exhausted and parked in the consumer-less DLQ,
 * a processor outage longer than the back-off), leaving the photo in `processing` forever.
 * Every 15 minutes, media stale for `MEDIA_RECONCILE.staleAfterMs` gets its outbox row reset so
 * the relay publishes it again; after `maxRequeues` it is failed as `processing_timeout` so the
 * uploader sees an error and can retry instead of a spinner. Idempotent.
 */
export interface MediaReconcileDeps {
  repo: Pick<MediaPipelineRepository, 'requeueStuck'>;
  log: Logger;
  now?: () => number;
}

export async function reconcileStuckMedia(
  deps: MediaReconcileDeps,
): Promise<{ requeued: number; failed: number }> {
  const now = (deps.now ?? Date.now)();
  const result = await deps.repo.requeueStuck({
    staleBefore: new Date(now - MEDIA_RECONCILE.staleAfterMs),
    maxRequeues: MEDIA_RECONCILE.maxRequeues,
    limit: MEDIA_RECONCILE.batch,
  });
  if (result.requeued > 0 || result.failed > 0) {
    deps.log.warn('reconciled stuck media', { ...result });
  }
  return result;
}
