import { describe, expect, it } from 'vitest';
import { clampTimelineHeight, getTimelineLayout } from '../timelineLayout';

const at = (height: number, rowCount: number, workspaceHeight: number | null = null) => {
  const layout = getTimelineLayout({ height, rowCount, rowHeight: 20, fixedHeight: 20, workspaceHeight });
  return [layout.visibleRows, layout.celTrackHeight];
};

describe('getTimelineLayout', () => {
  it('shows up to six rows until it is resized', () => {
    expect(at(0, 0)).toEqual([0, 42]);
    expect(at(0, 3)).toEqual([3, 42]);
    expect(at(0, 9)).toEqual([6, 42]);
  });

  it('gives the added height to hidden rows first, then to the cels', () => {
    expect(at(45, 9)).toEqual([8, 42]);
    expect(at(90, 9)).toEqual([9, 72]);
    expect(at(30, 0)).toEqual([0, 72]);
    expect(at(-60, 9)).toEqual([3, 42]);
    expect(at(-999, 9)).toEqual([1, 42]);
  });

  it('leaves room for the picture in a small workspace', () => {
    expect(at(0, 9, 400)).toEqual([4, 42]);
    expect(at(120, 0, 300)).toEqual([0, 80]);
    expect(at(0, 9, 100)).toEqual([1, 42]);
  });

  it('makes the cels higher for their drawings where there is room', () => {
    const withPictures = (height: number, workspaceHeight: number | null) =>
      getTimelineLayout({
        height,
        rowCount: 0,
        rowHeight: 20,
        fixedHeight: 20,
        workspaceHeight,
        hasPictures: true,
      }).celTrackHeight;
    expect(withPictures(0, null)).toBe(72);
    expect(withPictures(30, null)).toBe(102);
    expect(withPictures(0, 250)).toBe(50);
  });

  it('stops where nothing more can be shown', () => {
    expect(clampTimelineHeight(9999, 9, 20)).toBe(180);
    expect(clampTimelineHeight(-9999, 0, 20)).toBe(0);
  });
});
