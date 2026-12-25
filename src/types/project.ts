import type { CanvasColorMode } from './editor';

export type PageSide = 'left' | 'right';

/** Print guides in millimetres, centered on the paper. */
export interface PrintGuides {
  trimWidthMm: number;
  trimHeightMm: number;
  bleedMm: number;
  innerWidthMm: number;
  innerHeightMm: number;
}

/** Settings every new page of a project is created with. */
export interface ProjectPageSpec {
  width: number;
  height: number;
  dpi: number;
  colorMode: CanvasColorMode;
  backgroundColor: string;
  toneFrequency: number;
  frameFolder: boolean;
  guides: PrintGuides | null;
}

export interface ProjectLayout {
  /** Show pages in pairs, as in a bound book. */
  facing: boolean;
  binding: PageSide;
  /** Side of the spread the first page is on. */
  startSide: PageSide;
}

export interface ProjectPage {
  id: string;
  path: string;
  missing: boolean;
  /** Two pages on one canvas. */
  spread?: boolean;
}

export interface ComicProject {
  path: string;
  title: string;
  layout: ProjectLayout;
  page: ProjectPageSpec;
  pages: ProjectPage[];
}

export interface NewProjectOptions {
  name: string;
  layout: ProjectLayout;
  page: ProjectPageSpec;
  pageCount: number;
}
