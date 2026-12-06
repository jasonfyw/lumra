'use client';

import type { PublicGallery, PublicMediaItem } from '@lumra/contracts';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { GalleryHero } from './gallery-hero';
import { JustifiedGrid, type JustifiedGridHandle } from './justified-grid';
import { Lightbox } from './lightbox';
import { LumraBadge } from './lumra-badge';

export interface GalleryViewProps {
  gallery: PublicGallery;
  items: readonly PublicMediaItem[];
  /** Forwarded to the grid: ids of the tiles currently rendered. */
  onVisibleItemsChange?(ids: string[]): void;
  /** Index of the item shown in the lightbox, or null when it is closed. */
  onLightboxIndexChange?(index: number | null): void;
  /** Actions rendered in the hero (the live page passes "Download all"). */
  heroActions?: ReactNode;
  /** Called with an item's id when any of its images (hero, tile, lightbox) fails to load. */
  onImageError?(id: string): void;
}

/**
 * Recipient gallery screen (PRD §3 J3): hero, justified grid and lightbox. Purely
 * presentational — the page supplies a parsed `PublicGalleryResponse`.
 *
 * On close, the grid scrolls the current item's row into view and focuses its tile (which is
 * the originating tile unless the viewer navigated inside the lightbox).
 */
export function GalleryView({
  gallery,
  items,
  onVisibleItemsChange,
  onLightboxIndexChange,
  heroActions,
  onImageError,
}: GalleryViewProps) {
  const gridRef = useRef<JustifiedGridHandle>(null);
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [revealIndex, setRevealIndex] = useState<number | null>(null);

  const close = useCallback(() => {
    setRevealIndex(openIndex);
    setOpenIndex(null);
  }, [openIndex]);

  // Runs after the lightbox's cleanup has released the scroll lock.
  useEffect(() => {
    if (revealIndex === null) return;
    gridRef.current?.revealItem(revealIndex, { focus: true });
    setRevealIndex(null);
  }, [revealIndex]);

  useEffect(() => {
    onLightboxIndexChange?.(openIndex);
  }, [openIndex, onLightboxIndexChange]);

  const open = openIndex !== null;

  return (
    <>
      <div inert={open}>
        <GalleryHero
          gallery={gallery}
          items={items}
          actions={heroActions}
          onImageError={onImageError}
        />
        <main className="mx-auto w-full max-w-[var(--content-max)] px-1 pb-10 sm:px-8">
          {items.length > 0 ? (
            <JustifiedGrid
              ref={gridRef}
              items={items}
              onOpen={setOpenIndex}
              onVisibleItemsChange={onVisibleItemsChange}
              onImageError={onImageError}
            />
          ) : (
            <p className="lm-title-display-sm px-3 py-24 text-center text-[var(--color-ink-muted)]">
              No photos in this gallery yet.
            </p>
          )}
        </main>
        {gallery.brandingVisible ? (
          <footer className="mx-auto flex w-full max-w-[var(--content-max)] px-4 pb-6 sm:px-8">
            <LumraBadge />
          </footer>
        ) : null}
      </div>
      {open ? (
        <Lightbox
          items={items}
          index={openIndex}
          onIndexChange={setOpenIndex}
          onClose={close}
          onImageError={onImageError}
        />
      ) : null}
    </>
  );
}
