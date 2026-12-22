import { t } from '../i18n';
import type {
  ComicProject,
  NumberStamp,
  PageNumbers,
  PrintGuides,
  ProjectLayout,
  ProjectPageSpec,
} from '../types/project';
import { mmToPixels } from './frameEngine';
import { buildCanvasFontString } from './mangaTextEngine';
import { TEXT_FONT_PRESETS } from './textSettings';

// Same limits as in src-tauri/src/project.rs.
export const MAX_START_NUMBER = 9999;
export const MAX_NUMBER_SIZE_MM = 20;
export const MAX_NUMBER_MARGIN_MM = 500;

export const DEFAULT_PAGE_NUMBERS: PageNumbers = {
  enabled: true,
  start: 1,
  firstPage: 1,
  fontFamily: TEXT_FONT_PRESETS[0].value,
  sizeMm: 3,
  color: 'black',
  outline: true,
  edge: 'bottom',
  place: 'outer',
  marginXMm: 8,
  marginYMm: 8,
};

/** Font size the digits are measured at. */
const MEASURE_PX = 100;
/** Width in project pages from which a page counts as a spread. */
const SPREAD_MIN_PAGES = 1.5;
/** Outline width in digit heights. */
const OUTLINE_RATIO = 0.15;

export interface NumberImage {
  url: string;
  width: number;
  height: number;
}

interface PageSize {
  width: number;
  height: number;
  dpi?: number;
}

/** Text of the page at `index` (from 0), or null when it shows no number. */
export function pageNumberText(numbers: PageNumbers | null, index: number): string | null {
  if (!numbers?.enabled || index < 0 || index + 1 < numbers.firstPage) return null;
  return String(numbers.start + index);
}

/** Pages alternate sides in the bound book, also while they are viewed as single pages. */
export function numberAlign(
  { place }: PageNumbers,
  layout: ProjectLayout,
  index: number
): NumberStamp['align'] {
  if (place === 'center') return 'center';
  const isLeftPage = (layout.startSide === 'left') === (index % 2 === 0);
  return isLeftPage === (place === 'outer') ? 'left' : 'right';
}

/** Draws a number with digits of the chosen height. Returns null without canvas support. */
export function renderNumberImage(
  text: string,
  numbers: Pick<PageNumbers, 'fontFamily' | 'sizeMm' | 'color' | 'outline'>,
  dpi: number
): NumberImage | null {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;

  // All digits set the scale, so every number has the same size and baseline.
  const setFont = (fontSize: number) => {
    ctx.font = buildCanvasFontString({ fontSize, fontFamily: 'sans-serif' });
    // The browser ignores a font it cannot parse and keeps the line above.
    ctx.font = buildCanvasFontString({ fontSize, fontFamily: numbers.fontFamily });
  };
  setFont(MEASURE_PX);
  const digits = ctx.measureText('0123456789');
  const digitHeight = digits.actualBoundingBoxAscent + digits.actualBoundingBoxDescent;
  if (!(digitHeight > 0)) return null;
  const size = mmToPixels(numbers.sizeMm, dpi);
  const fontSize = (MEASURE_PX * size) / digitHeight;
  const outline = numbers.outline ? size * OUTLINE_RATIO : 0;
  const pad = Math.ceil(outline);

  setFont(fontSize);
  const { actualBoundingBoxLeft: left, actualBoundingBoxRight: right } = ctx.measureText(text);
  canvas.width = Math.max(1, Math.ceil(left + right)) + 2 * pad;
  canvas.height = Math.max(1, Math.ceil(size)) + 2 * pad;

  // Resizing the canvas has reset its state.
  setFont(fontSize);
  const x = pad + left;
  const y = pad + (digits.actualBoundingBoxAscent * size) / digitHeight;
  const [fill, stroke] = numbers.color === 'black' ? ['#000000', '#ffffff'] : ['#ffffff', '#000000'];
  if (outline > 0) {
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2 * outline;
    ctx.strokeStyle = stroke;
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
  return { url: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
}

/**
 * Print guides for a page of this size. A spread in one file is about twice as wide as a page: its
 * margins at the outer edges stay the same. `guides_for` in src-tauri/src/project.rs does the same.
 */
export function guidesForPage(
  { guides, width, dpi }: Pick<ProjectPageSpec, 'guides' | 'width' | 'dpi'>,
  page: Pick<PageSize, 'width' | 'dpi'>
): PrintGuides | null {
  if (!guides) return null;
  const pageMm = (width * 25.4) / dpi;
  const widthMm = (page.width * 25.4) / (page.dpi ?? 300);
  if (widthMm <= SPREAD_MIN_PAGES * pageMm) return guides;
  const extra = widthMm - pageMm;
  return {
    ...guides,
    trimWidthMm: guides.trimWidthMm + extra,
    innerWidthMm: guides.innerWidthMm + extra,
  };
}

/**
 * Top left corner of the number image on the page. Distances count from the trim edge, or from
 * the paper edge without guides. `draw_stamp` in src-tauri/src/project_export.rs does the same.
 */
export function placeNumber(
  numbers: PageNumbers,
  align: NumberStamp['align'],
  page: PageSize,
  guides: PrintGuides | null,
  image: Pick<NumberImage, 'width' | 'height'>
): { x: number; y: number } {
  const px = (mm: number) => mmToPixels(mm, page.dpi ?? 300);
  const trimWidth = guides ? Math.min(px(guides.trimWidthMm), page.width) : page.width;
  const trimHeight = guides ? Math.min(px(guides.trimHeightMm), page.height) : page.height;
  const left = (page.width - trimWidth) / 2;
  const top = (page.height - trimHeight) / 2;
  const marginX = px(numbers.marginXMm);
  const marginY = px(numbers.marginYMm);
  return {
    x:
      align === 'left'
        ? left + marginX
        : align === 'center'
          ? (page.width - image.width) / 2
          : left + trimWidth - marginX - image.width,
    y: numbers.edge === 'top' ? top + marginY : top + trimHeight - marginY - image.height,
  };
}

/** Draws the numbers of the given pages for the export. */
export function createNumberStamps(project: ComicProject, ids: readonly string[]): NumberStamp[] {
  const { pageNumbers: numbers, layout, page } = project;
  if (!numbers) return [];
  const wanted = new Set(ids);
  return project.pages.flatMap(({ id }, index) => {
    const text = wanted.has(id) ? pageNumberText(numbers, index) : null;
    if (text === null) return [];
    const image = renderNumberImage(text, numbers, page.dpi);
    if (!image) throw new Error(t('The page numbers could not be drawn.'));
    const binary = atob(image.url.slice(image.url.indexOf(',') + 1));
    return {
      id,
      png: Array.from(binary, (c) => c.charCodeAt(0)),
      dpi: page.dpi,
      align: numberAlign(numbers, layout, index),
      edge: numbers.edge,
      marginXMm: numbers.marginXMm,
      marginYMm: numbers.marginYMm,
    };
  });
}
