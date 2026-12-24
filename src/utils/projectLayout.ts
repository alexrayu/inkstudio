import type { ProjectLayout, ProjectPage } from '../types/project';

export interface PageSlot {
  page: ProjectPage;
  /** Position in reading order, from 0. */
  index: number;
}

/** One row of the page list. Without facing pages only `left` is set. */
export interface PageRow {
  left: PageSlot | null;
  right: PageSlot | null;
}

/**
 * Arranges pages the way they lie in the bound book. The side the reader starts on follows the
 * binding; a first page on the other side stands alone.
 */
export function arrangePages(pages: readonly ProjectPage[], layout: ProjectLayout): PageRow[] {
  const slots = pages.map((page, index) => ({ page, index }));
  if (!layout.facing) return slots.map((slot) => ({ left: slot, right: null }));

  const leading = layout.binding;
  const rows: PageRow[] = [];
  let next = 0;
  if (slots.length > 0 && layout.startSide !== leading) {
    rows.push({
      left: layout.startSide === 'left' ? slots[0] : null,
      right: layout.startSide === 'right' ? slots[0] : null,
    });
    next = 1;
  }
  for (; next < slots.length; next += 2) {
    const first = slots[next];
    const second = slots[next + 1] ?? null;
    rows.push(leading === 'left' ? { left: first, right: second } : { left: second, right: first });
  }
  return rows;
}

/**
 * Moves the given pages, in their current order, in front of the page at `targetIndex`
 * (`ids.length` moves them to the end).
 */
export function movePages(
  ids: readonly string[],
  moving: ReadonlySet<string>,
  targetIndex: number
): string[] {
  const before = ids.slice(0, targetIndex).filter((id) => !moving.has(id));
  const after = ids.slice(targetIndex).filter((id) => !moving.has(id));
  return [...before, ...ids.filter((id) => moving.has(id)), ...after];
}

/**
 * Page indexes (from 0, in reading order) of a list such as "1-4, 7", or null when the text is
 * not a valid list. Accepts full-width digits and separators.
 */
export function parsePageRange(text: string, pageCount: number): number[] | null {
  const indexes = new Set<number>();
  for (const part of text.normalize('NFKC').split(/[,\u3001]/)) {
    const match = /^\s*(\d+)\s*(?:[-\u2013]\s*(\d+)\s*)?$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from < 1 || from > to || to > pageCount) return null;
    for (let page = from; page <= to; page++) indexes.add(page - 1);
  }
  return [...indexes].sort((a, b) => a - b);
}
