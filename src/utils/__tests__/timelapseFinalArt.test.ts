import { describe, expect, it } from 'vitest';
import { finalArtAlphaAt, planTimelapseFinalArt } from '../timelapseFinalArt';
import { sampleTimelapseFrameIndices } from '../timelapseEngine';

describe('finished artwork at the edges of a time-lapse', () => {
  const sampled = sampleTimelapseFrameIndices(100, '15s', 30);

  it('keeps the chosen length and still plays the whole recording', () => {
    const plan = planTimelapseFinalArt(sampled, 'both', 30, true);
    expect(plan.indices).toHaveLength(450);
    expect(new Set(plan.indices).size).toBe(100);
    expect(plan.introHold).toBe(30);
    expect(plan.outroHold).toBe(30);

    expect(finalArtAlphaAt(plan, 0)).toBe(1);
    expect(finalArtAlphaAt(plan, 29)).toBe(1);
    expect(finalArtAlphaAt(plan, 36)).toBeGreaterThan(0);
    expect(finalArtAlphaAt(plan, 36)).toBeLessThan(1);
    expect(finalArtAlphaAt(plan, 42)).toBe(0);
    expect(finalArtAlphaAt(plan, 407)).toBe(0);
    expect(finalArtAlphaAt(plan, 420)).toBe(1);
    expect(finalArtAlphaAt(plan, 449)).toBe(1);
  });

  it('shows only the chosen edge, and nothing when off', () => {
    const start = planTimelapseFinalArt(sampled, 'start', 30, true);
    expect(finalArtAlphaAt(start, 0)).toBe(1);
    expect(finalArtAlphaAt(start, 449)).toBe(0);
    const end = planTimelapseFinalArt(sampled, 'end', 30, true);
    expect(finalArtAlphaAt(end, 0)).toBe(0);
    expect(finalArtAlphaAt(end, 449)).toBe(1);
    const off = planTimelapseFinalArt(sampled, 'off', 30, true);
    expect(off.indices).toBe(sampled);
    expect(finalArtAlphaAt(off, 0)).toBe(0);
    expect(finalArtAlphaAt(off, 449)).toBe(0);
  });

  it('makes a full-length clip longer and leaves short clips mostly to the recording', () => {
    const full = sampleTimelapseFrameIndices(200, 'full', 30);
    expect(planTimelapseFinalArt(full, 'both', 30, false).indices).toHaveLength(284);

    const short = planTimelapseFinalArt(
      sampleTimelapseFrameIndices(100, 'custom', 30, 2),
      'both',
      30,
      true
    );
    expect(short.indices).toHaveLength(60);
    expect(short.introHold + short.introFade).toBe(12);
  });
});
