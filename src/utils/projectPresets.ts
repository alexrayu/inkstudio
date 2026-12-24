import type { CanvasColorMode } from '../types/editor';
import type { PrintGuides, ProjectLayout } from '../types/project';

/** Paper and guide sizes of a comic project preset, in millimetres. */
export interface ProjectPreset {
  id: string;
  name: string;
  paperWidthMm: number;
  paperHeightMm: number;
  dpi: number;
  colorMode: CanvasColorMode;
  toneFrequency: number;
  guides: PrintGuides | null;
  layout: ProjectLayout;
}

const MM_PER_INCH = 25.4;

/** Bound right to left: page 1 is a left page. */
const MANGA_LAYOUT: ProjectLayout = { facing: true, binding: 'right', startSide: 'left' };
/** Bound left to right: page 1 is a right page. */
const WESTERN_LAYOUT: ProjectLayout = { facing: true, binding: 'left', startSide: 'right' };

export const PROJECT_PRESETS: ProjectPreset[] = [
  {
    id: 'manga-commercial-b4',
    name: 'Commercial Manga (B4 paper)',
    paperWidthMm: 257,
    paperHeightMm: 364,
    dpi: 600,
    colorMode: 'monochrome',
    toneFrequency: 60,
    guides: { trimWidthMm: 220, trimHeightMm: 310, bleedMm: 5, innerWidthMm: 180, innerHeightMm: 270 },
    layout: MANGA_LAYOUT,
  },
  {
    id: 'doujinshi-b5',
    name: 'Doujinshi B5 (A4 paper)',
    paperWidthMm: 210,
    paperHeightMm: 297,
    dpi: 600,
    colorMode: 'monochrome',
    toneFrequency: 60,
    guides: { trimWidthMm: 182, trimHeightMm: 257, bleedMm: 3, innerWidthMm: 150, innerHeightMm: 220 },
    layout: MANGA_LAYOUT,
  },
  {
    id: 'doujinshi-a5',
    name: 'Doujinshi A5 (B5 paper)',
    paperWidthMm: 182,
    paperHeightMm: 257,
    dpi: 600,
    colorMode: 'monochrome',
    toneFrequency: 60,
    guides: { trimWidthMm: 148, trimHeightMm: 210, bleedMm: 3, innerWidthMm: 117, innerHeightMm: 174 },
    layout: MANGA_LAYOUT,
  },
  {
    id: 'us-comic',
    name: 'US Comic Book',
    paperWidthMm: 190.5,
    paperHeightMm: 282.6,
    dpi: 300,
    colorMode: 'color',
    toneFrequency: 60,
    guides: { trimWidthMm: 168.3, trimHeightMm: 260.4, bleedMm: 3.2, innerWidthMm: 152.4, innerHeightMm: 244.5 },
    layout: WESTERN_LAYOUT,
  },
  {
    id: 'a4-album',
    name: 'A4 Album',
    paperWidthMm: 230,
    paperHeightMm: 317,
    dpi: 300,
    colorMode: 'color',
    toneFrequency: 60,
    guides: { trimWidthMm: 210, trimHeightMm: 297, bleedMm: 3, innerWidthMm: 180, innerHeightMm: 267 },
    layout: WESTERN_LAYOUT,
  },
  {
    // 800 x 1280 px, same strip as the "Webtoon Episode" canvas preset.
    id: 'webtoon',
    name: 'Webtoon',
    paperWidthMm: (800 / 150) * MM_PER_INCH,
    paperHeightMm: (1280 / 150) * MM_PER_INCH,
    dpi: 150,
    colorMode: 'color',
    toneFrequency: 60,
    guides: null,
    layout: { facing: false, binding: 'left', startSide: 'right' },
  },
];

export function mmToWholePixels(mm: number, dpi: number): number {
  return Math.max(1, Math.round((mm * dpi) / MM_PER_INCH));
}

/** A guide has to fit into the one around it: inner frame < trim, trim plus bleed < paper. */
export function guidesFitPaper(guides: PrintGuides, paperWidthMm: number, paperHeightMm: number): boolean {
  return (
    guides.innerWidthMm <= guides.trimWidthMm &&
    guides.innerHeightMm <= guides.trimHeightMm &&
    guides.trimWidthMm + 2 * guides.bleedMm <= paperWidthMm + 0.05 &&
    guides.trimHeightMm + 2 * guides.bleedMm <= paperHeightMm + 0.05
  );
}
