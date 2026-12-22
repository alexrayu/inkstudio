import { describe, expect, it } from 'vitest';
import type { ProjectLayout, ProjectPage } from '../../types/project';
import { DEFAULT_PAGE_NUMBERS, guidesForPage, numberAlign, pageNumberText, placeNumber } from '../pageNumbers';
import { arrangePages } from '../projectLayout';

const numbers = DEFAULT_PAGE_NUMBERS;

describe('pageNumberText', () => {
  it('counts from the first number and skips the first pages', () => {
    const from25 = { ...numbers, start: 25, firstPage: 2 };
    expect([0, 1, 2].map((i) => pageNumberText(from25, i))).toEqual([null, '26', '27']);
    expect(pageNumberText({ ...numbers, start: 0 }, 0)).toBe('0');
  });

  it('is empty when switched off, not set up or outside the project', () => {
    expect(pageNumberText({ ...numbers, enabled: false }, 0)).toBeNull();
    expect(pageNumberText(null, 0)).toBeNull();
    expect(pageNumberText(numbers, -1)).toBeNull();
  });
});

describe('numberAlign', () => {
  it('puts outer numbers on the side each page has in the Pages panel', () => {
    const pages = Array.from({ length: 5 }, (_, i): ProjectPage => ({ id: `${i}`, path: '', missing: false }));
    for (const binding of ['left', 'right'] as const) {
      for (const startSide of ['left', 'right'] as const) {
        const layout: ProjectLayout = { facing: true, binding, startSide };
        for (const row of arrangePages(pages, layout)) {
          for (const side of ['left', 'right'] as const) {
            const slot = row[side];
            if (!slot) continue;
            expect(numberAlign({ ...numbers, place: 'outer' }, layout, slot.index)).toBe(side);
            expect(numberAlign({ ...numbers, place: 'inner' }, layout, slot.index)).not.toBe(side);
            expect(numberAlign({ ...numbers, place: 'center' }, layout, slot.index)).toBe('center');
          }
        }
      }
    }
  });

  it('does not depend on the page view', () => {
    const layout: ProjectLayout = { facing: false, binding: 'right', startSide: 'left' };
    expect([0, 1].map((i) => numberAlign({ ...numbers, place: 'outer' }, layout, i))).toEqual(['left', 'right']);
    expect([0, 1].map((i) => numberAlign({ ...numbers, place: 'inner' }, layout, i))).toEqual(['right', 'left']);
  });
});

// Same sizes as `crops_spreads_around_both_pages` in Rust
describe('guidesForPage', () => {
  const guides = { trimWidthMm: 25.4, trimHeightMm: 50.8, bleedMm: 2.54, innerWidthMm: 12.7, innerHeightMm: 25.4 };
  const spec = { guides, width: 200, dpi: 100 };

  it('widens the guides on spreads by the second page', () => {
    const trim = (width: number, dpi: number) => {
      const found = guidesForPage(spec, { width, dpi })!;
      expect(found.trimWidthMm - found.innerWidthMm).toBeCloseTo(12.7);
      expect(found).toMatchObject({ trimHeightMm: 50.8, bleedMm: 2.54, innerHeightMm: 25.4 });
      return Math.round((found.trimWidthMm * dpi) / 25.4);
    };
    expect([200, 290, 301, 400].map((width) => trim(width, 100))).toEqual([100, 100, 201, 300]);
    expect([400, 800].map((width) => trim(width, 200))).toEqual([200, 600]);
    expect(guidesForPage({ ...spec, guides: null }, { width: 400, dpi: 100 })).toBeNull();
  });
});

// Same page, distances and results as `places_page_numbers_from_the_trim_or_paper_edge` in Rust
describe('placeNumber', () => {
  const page = { width: 300, height: 400, dpi: 100 };
  const guides = { trimWidthMm: 50.8, trimHeightMm: 76.2, bleedMm: 0, innerWidthMm: 10, innerHeightMm: 10 };
  const image = { width: 20, height: 10 };
  const place = (align: 'left' | 'center' | 'right', edge: 'top' | 'bottom', withGuides = true) => {
    const { x, y } = placeNumber(
      { ...numbers, edge, marginXMm: 25.4, marginYMm: 12.7 },
      align,
      page,
      withGuides ? guides : null,
      image
    );
    return [Math.round(x), Math.round(y)];
  };

  it('measures from the trim edge, or from the paper edge without guides', () => {
    expect(place('left', 'top')).toEqual([150, 100]);
    expect(place('right', 'bottom')).toEqual([130, 290]);
    expect(place('center', 'bottom')).toEqual([140, 290]);
    expect(place('left', 'top', false)).toEqual([100, 50]);
  });
});
