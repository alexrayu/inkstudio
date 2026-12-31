/** Rows of the camera, layers and sounds that show without resizing; more of them scroll */
const DEFAULT_ROWS = 6;
const CEL_TRACK_HEIGHT = 42;
/** What the cel track gets on top when its cels show their drawings, px */
export const CEL_PICTURE_HEIGHT = 30;
const MAX_CEL_TRACK_GROWTH = 120;
/** Header, bar below the tracks and paddings, px */
const CHROME_HEIGHT = 80;
/** Part of the workspace that the timeline may cover */
const MAX_SHARE = 0.6;

/** `height` is what the user added to the timeline by dragging its edge, px. It can be negative. */
export function clampTimelineHeight(height: number, rowCount: number, rowHeight: number): number {
  const rows = Math.min(rowCount, DEFAULT_ROWS);
  const min = (1 - Math.max(1, rows)) * rowHeight;
  const max = (rowCount - rows) * rowHeight + MAX_CEL_TRACK_GROWTH;
  return Math.max(min, Math.min(max, height));
}

export function getTimelineLayout(options: {
  height: number;
  rowCount: number;
  rowHeight: number;
  /** Frame numbers and the other rows of cels, always visible */
  fixedHeight: number;
  /** `null` when it isn't known */
  workspaceHeight: number | null;
  /** Whether the cels show their drawings */
  hasPictures?: boolean;
}): { visibleRows: number; celTrackHeight: number } {
  const { rowCount, rowHeight, fixedHeight, workspaceHeight } = options;
  const height = clampTimelineHeight(options.height, rowCount, rowHeight);
  const space =
    workspaceHeight === null
      ? Infinity
      : Math.max(0, workspaceHeight * MAX_SHARE - CHROME_HEIGHT - fixedHeight - CEL_TRACK_HEIGHT);
  const defaultRows = Math.min(rowCount, DEFAULT_ROWS);
  // First more rows, then a higher cel track
  const wantedRows = Math.min(rowCount, defaultRows + Math.floor(height / rowHeight));
  const visibleRows = Math.max(Math.min(rowCount, 1), Math.min(wantedRows, Math.floor(space / rowHeight)));
  const growth = Math.max(0, height - (wantedRows - defaultRows) * rowHeight);
  const free = Math.max(0, space - visibleRows * rowHeight);
  const isAllShown = wantedRows === rowCount;
  return {
    visibleRows,
    celTrackHeight:
      CEL_TRACK_HEIGHT +
      Math.round(
        Math.min((options.hasPictures ? CEL_PICTURE_HEIGHT : 0) + (isAllShown ? growth : 0), free)
      ),
  };
}
