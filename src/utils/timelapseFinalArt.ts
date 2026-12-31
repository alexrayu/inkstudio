/**
 * Finished-artwork intro / outro for time-lapse videos.
 *
 * The finished picture is held for about a second at the start and / or the end and cross-fades
 * with the recording. The preview player, MediaRecorder export, and FFmpeg export share this plan.
 */

import { safeLocalStorageGetItem, safeLocalStorageSetItem } from './safeStorage';

export type TimelapseFinalArtMode = 'off' | 'start' | 'end' | 'both';

const HOLD_SEC = 1;
const FADE_SEC = 0.4;
/** Very short clips keep most of their length for the recording itself. */
const MAX_EDGE_SHARE = 0.2;

const PREF_LS_KEY = 'inkstudio_timelapse_final_art_v1';

export interface TimelapseFinalArtPlan {
  /** Captured-frame index for every output frame, including those under the finished artwork. */
  indices: number[];
  introHold: number;
  introFade: number;
  outroFade: number;
  outroHold: number;
}

/**
 * Adds the finished-artwork parts to a sampled timeline. With `keepLength` the recording is
 * squeezed so the clip keeps its chosen length, otherwise the clip gets longer.
 */
export function planTimelapseFinalArt(
  sampled: number[],
  mode: TimelapseFinalArtMode,
  fps: number,
  keepLength: boolean
): TimelapseFinalArtPlan {
  const plan: TimelapseFinalArtPlan = {
    indices: sampled,
    introHold: 0,
    introFade: 0,
    outroFade: 0,
    outroHold: 0,
  };
  if (mode === 'off' || sampled.length < 2) return plan;

  const wanted = Math.round((HOLD_SEC + FADE_SEC) * fps);
  const edge = keepLength
    ? Math.min(wanted, Math.floor(sampled.length * MAX_EDGE_SHARE))
    : wanted;
  const fade = Math.round((edge * FADE_SEC) / (HOLD_SEC + FADE_SEC));
  const hold = edge - fade;
  if (hold < 1) return plan;

  if (mode !== 'end') {
    plan.introHold = hold;
    plan.introFade = fade;
  }
  if (mode !== 'start') {
    plan.outroFade = fade;
    plan.outroHold = hold;
  }

  const intro = plan.introHold + plan.introFade;
  const outro = plan.outroFade + plan.outroHold;
  const mainLength = keepLength ? sampled.length - intro - outro : sampled.length;
  const main: number[] = [];
  for (let i = 0; i < mainLength; i++) {
    const pos = mainLength === 1 ? 1 : i / (mainLength - 1);
    main.push(sampled[Math.round(pos * (sampled.length - 1))]);
  }
  plan.indices = [
    ...new Array<number>(intro).fill(sampled[0]),
    ...main,
    ...new Array<number>(outro).fill(sampled[sampled.length - 1]),
  ];
  return plan;
}

/** Opacity of the finished artwork over the recording at an output frame. */
export function finalArtAlphaAt(plan: TimelapseFinalArtPlan, frame: number): number {
  const intro = plan.introHold + plan.introFade;
  if (frame < plan.introHold) return 1;
  if (frame < intro) return 1 - (frame - plan.introHold + 1) / (plan.introFade + 1);

  const outroStart = plan.indices.length - plan.outroFade - plan.outroHold;
  if (frame < outroStart) return 0;
  return Math.min(1, (frame - outroStart + 1) / (plan.outroFade + 1));
}

export function planShowsFinalArt(plan: TimelapseFinalArtPlan): boolean {
  return plan.introHold > 0 || plan.outroHold > 0;
}

export function loadSavedFinalArtMode(): TimelapseFinalArtMode {
  const raw = safeLocalStorageGetItem(PREF_LS_KEY);
  return raw === 'off' || raw === 'start' || raw === 'end' ? raw : 'both';
}

export function saveFinalArtMode(mode: TimelapseFinalArtMode): void {
  safeLocalStorageSetItem(PREF_LS_KEY, mode, 'timelapse finished artwork');
}
