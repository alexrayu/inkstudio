import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from '../icons';
import { useI18n } from '../i18n';
import { IconButton } from './ui/IconButton';

interface ScrollableTabRowProps {
  /** The scrolling strip inside `children`. */
  stripRef: React.RefObject<HTMLElement | null>;
  /** False while the tabs are laid out as a menu, which needs no arrows. */
  enabled: boolean;
  children: React.ReactNode;
}

/**
 * Puts arrows at both ends of a tab strip that is too long, for a pen that has no wheel.
 * An arrow with nothing left to show is dimmed, not removed: the strip must not change its
 * width while it scrolls.
 */
export const ScrollableTabRow: React.FC<ScrollableTabRowProps> = ({ stripRef, enabled, children }) => {
  const { t } = useI18n();
  const rowRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(false);

  const measure = useCallback(() => {
    const row = rowRef.current;
    const strip = stripRef.current;
    if (!row || !strip) return;
    // Rounding can add a pixel to tabs that fit. The arrows take room from the strip, so they
    // go only when the tabs fit beside them: with one limit for both they could come and go
    // without end.
    const tabsWidth = strip.scrollWidth - 1;
    const besideArrows = strip.clientWidth;
    const wholeRow = row.clientWidth;
    setOverflows((shown) => tabsWidth > (shown ? besideArrows : wholeRow));
    setAtStart(strip.scrollLeft <= 1);
    setAtEnd(strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1);
  }, [stripRef]);

  // Tabs come, go and get other names with a render
  useLayoutEffect(measure);
  useEffect(() => {
    if (!rowRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, [measure]);

  const scroll = (direction: -1 | 1) => {
    const strip = stripRef.current;
    strip?.scrollBy({ left: direction * strip.clientWidth * 0.75, behavior: 'smooth' });
  };
  const showArrows = enabled && overflows;

  return (
    <div ref={rowRef} className="flex items-center min-w-0" onScrollCapture={measure}>
      {showArrows && (
        <IconButton
          size="xs"
          data-testid="tab-row-scroll-left"
          disabled={atStart}
          onClick={() => scroll(-1)}
          title={t('Scroll groups left')}
          icon={<ChevronLeft className="w-3 h-3" />}
        />
      )}
      {children}
      {showArrows && (
        <IconButton
          size="xs"
          data-testid="tab-row-scroll-right"
          disabled={atEnd}
          onClick={() => scroll(1)}
          title={t('Scroll groups right')}
          icon={<ChevronRight className="w-3 h-3" />}
        />
      )}
    </div>
  );
};
