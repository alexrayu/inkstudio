import { describe, expect, it } from 'vitest';
import type { AnimationCamera, CameraPose } from '../../types/editor';
import { dragCameraPose, hitTestCameraFrame } from '../CameraFrameOverlay';

const camera: AnimationCamera = {
  enabled: true,
  width: 400,
  height: 200,
  keys: [{ frame: 0, x: 500, y: 300, zoom: 2, rotation: 0, easing: 'ease' }],
};
/** Shows 200 × 100 px of the canvas */
const pose: CameraPose = { x: 500, y: 300, zoom: 2, rotation: 0 };

describe('dragging the camera frame', () => {
  it('finds the corners, the rotate handle and the inside, also of a turned frame', () => {
    const hit = (x: number, y: number, p = pose, viewZoom = 1) =>
      hitTestCameraFrame(camera, p, { x, y }, viewZoom);
    expect(hit(500, 300)).toBe('move');
    expect(hit(605, 355)).toBe('zoom');
    expect(hit(400, 250)).toBe('zoom');
    expect(hit(500, 222)).toBe('rotate');
    expect(hit(700, 300)).toBeNull();
    // The handles stay the same size on the screen
    expect(hit(605, 355, pose, 4)).toBeNull();
    expect(hit(500, 243, pose, 4)).toBe('rotate');

    // 20 × 10 px on the screen
    expect(hit(500, 300, pose, 0.1)).toBe('move');

    const turned = { ...pose, rotation: 90 };
    expect(hit(450, 400, turned)).toBe('zoom');
    expect(hit(578, 300, turned)).toBe('rotate');
    expect(hit(590, 300, { ...pose, rotation: 90 }, 4)).toBeNull();
  });

  it('moves with the pointer, straight with Shift', () => {
    const from = { x: 510, y: 310 };
    const to = { x: 540, y: 320 };
    expect(dragCameraPose(pose, 'move', from, to, false)).toEqual({ ...pose, x: 530, y: 310 });
    expect(dragCameraPose(pose, 'move', from, to, true)).toEqual({ ...pose, x: 530 });
  });

  it('zooms in when a corner is pulled to the center', () => {
    const next = dragCameraPose(pose, 'zoom', { x: 600, y: 350 }, { x: 550, y: 325 }, false);
    expect(next).toEqual({ ...pose, zoom: 4 });
  });

  it('turns with the handle, in steps of 15° with Shift', () => {
    const top = { x: 500, y: 200 };
    expect(dragCameraPose(pose, 'rotate', top, { x: 600, y: 300 }, false).rotation).toBeCloseTo(90);
    expect(dragCameraPose(pose, 'rotate', top, { x: 400, y: 300 }, false).rotation).toBeCloseTo(-90);
    expect(dragCameraPose(pose, 'rotate', top, { x: 530, y: 210 }, true).rotation).toBe(15);
  });
});
