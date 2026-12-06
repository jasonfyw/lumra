import { describe, expect, it } from 'vitest';
import { PUBLIC_GALLERY } from '@lumra/config';
import type { PublicGalleryResponse, PublicMediaItem } from '@lumra/contracts';
import {
  addDownloads,
  addPreviews,
  cacheFromPayload,
  chunk,
  downloadNeeded,
  dropPreview,
  imageRetryDelay,
  previewsNeeded,
  withUrls,
} from './media-urls';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number, status: PublicMediaItem['status'] = 'ready'): PublicMediaItem => ({
  id: id(n),
  status,
  width: status === 'ready' ? 300 : null,
  height: status === 'ready' ? 200 : null,
  uploadOrder: n,
  filename: `p${n}.jpg`,
  variants: [],
});
const v = (url: string) => [{ width: 320, url }];
const now = 1_000_000;

describe('media URL cache', () => {
  it('seeds from the payload and applies URLs to ready items only', () => {
    const payload: PublicGalleryResponse = {
      gallery: {
        id: id(99),
        slug: 's',
        title: 't',
        ownerName: null,
        coverMediaId: null,
        brandingVisible: true,
        contentVersion: 1,
      },
      items: [{ ...item(1), variants: v('/a') }, item(2), item(3, 'pending')],
      urlsExpireAt: new Date(now + 300_000).toISOString(),
    };
    const cache = cacheFromPayload(payload, now);
    const merged = withUrls(payload.items, cache, now);
    expect(merged.map((i) => i.variants.length)).toEqual([1, 0, 0]);
    expect(previewsNeeded(payload.items, cache, [id(1), id(2), id(3)], now)).toEqual([id(2)]);
  });

  it('re-mints when near expiry but keeps showing the old URL meanwhile', () => {
    const items = [item(1)];
    const cache = addPreviews(
      cacheFromPayload({ gallery: {} as never, items }, now),
      [{ id: id(1), variants: v('/old') }],
      now + 10_000,
    );
    expect(previewsNeeded(items, cache, [id(1)], now)).toEqual([id(1)]);
    expect(withUrls(items, cache, now + 60_000)[0]!.variants[0]!.url).toBe('/old');
  });

  it('hides expired download URLs', () => {
    const items = [item(1)];
    let cache = cacheFromPayload({ gallery: {} as never, items }, now);
    expect(downloadNeeded(cache, id(1), now)).toBe(true);
    cache = addDownloads(cache, [{ id: id(1), downloadUrl: '/dl' }], now + 300_000);
    expect(downloadNeeded(cache, id(1), now)).toBe(false);
    expect(withUrls(items, cache, now)[0]!.downloadUrl).toBe('/dl');
    expect(withUrls(items, cache, now + 300_001)[0]!.downloadUrl).toBeUndefined();
  });

  it('chunks batches', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('drops a failed preview so it is re-minted (blank gallery after publish)', () => {
    const items = [item(1), item(2)];
    let cache = addPreviews(
      cacheFromPayload({ gallery: {} as never, items }, now),
      [
        { id: id(1), variants: v('/m/a') },
        { id: id(2), variants: v('/m/b') },
      ],
      now + 300_000,
    );
    // A fresh URL is never re-minted on its own, even if the gateway rejected it.
    expect(previewsNeeded(items, cache, [id(1), id(2)], now)).toEqual([]);
    cache = dropPreview(cache, id(1));
    expect(previewsNeeded(items, cache, [id(1), id(2)], now)).toEqual([id(1)]);
    // The tile falls back to its placeholder instead of the rejected URL.
    expect(withUrls(items, cache, now)[0]!.variants).toEqual([]);
    expect(withUrls(items, cache, now)[1]!.variants).toEqual(v('/m/b'));
    expect(dropPreview(cache, id(1))).toBe(cache);
  });

  it('backs off image retries for longer than the KV negative-cache window, then gives up', () => {
    const delays = PUBLIC_GALLERY.imageRetryDelaysMs;
    expect(imageRetryDelay(0)).toBeNull();
    expect(imageRetryDelay(1)).toBe(delays[0]);
    expect(imageRetryDelay(delays.length)).toBe(delays[delays.length - 1]);
    expect(imageRetryDelay(delays.length + 1)).toBeNull();
    expect(delays.reduce((sum, d) => sum + d, 0)).toBeGreaterThan(60_000);
  });
});
