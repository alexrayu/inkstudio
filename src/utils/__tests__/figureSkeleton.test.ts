// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { parseSkeleton } from '../figureSkeleton';
import {
  addSkeleton,
  applyBodyShape,
  applyFigureView,
  cloneMannequinState,
  createDefaultMannequinState,
  setupMannequinBody,
  type BodyShape,
  type MannequinBody,
} from '../mannequinBody';

const read = (name: string): ArrayBuffer => {
  const file = fs.readFileSync(`public/models/${name}`);
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
};
const rest = createDefaultMannequinState().shape;

describe('bones of the mannequin', () => {
  let model: Awaited<ReturnType<typeof parseSkeleton>>;
  let body: MannequinBody;

  beforeAll(async () => {
    model = await parseSkeleton(read('skeleton.glb'));
  });
  beforeEach(async () => {
    const { scene } = await new GLTFLoader().parseAsync(read('mannequin.glb'), '');
    body = setupMannequinBody(scene)!;
    scene.updateMatrixWorld(true);
  });

  const show = (view: 'skin' | 'bones', shape: BodyShape = rest) => {
    applyBodyShape(body, shape);
    applyFigureView(body, { view, shape });
  };
  const box = (mesh: THREE.Mesh) =>
    new THREE.Box3().setFromBufferAttribute(mesh.geometry.attributes.position as THREE.BufferAttribute);

  it('keeps the skin until the bones are there', () => {
    show('bones');
    expect(body.mesh.visible).toBe(true);
    addSkeleton(body, model);
    show('bones');
    const { mesh } = body.skeleton!;
    expect([body.mesh.visible, mesh.visible]).toEqual([false, true]);
    show('skin');
    expect([body.mesh.visible, mesh.visible]).toEqual([true, false]);
  });

  it('stays the size of the body for every slider extreme', () => {
    addSkeleton(body, model);
    for (const gender of [0, 1])
      for (const age of [0, 0.5, 1])
        for (const muscle of [0, 1])
          for (const weight of [0, 1]) {
            const shape = { gender, age, muscle, weight };
            show('bones', shape);
            const skin = box(body.mesh);
            const own = box(body.skeleton!.mesh);
            const height = skin.max.y - skin.min.y;
            const label = JSON.stringify(shape);
            expect(Math.abs(own.max.y - skin.max.y) / height, label).toBeLessThan(0.03);
            expect(Math.abs(own.min.y - skin.min.y) / height, label).toBeLessThan(0.03);
            expect(own.max.x / skin.max.x, label).toBeGreaterThan(0.85);
            expect(own.max.x / skin.max.x, label).toBeLessThan(1.08);
          }
  }, 60000);

  it('moves with the joints of the figure', () => {
    addSkeleton(body, model);
    show('bones');
    const { mesh } = body.skeleton!;
    const forearm = body.extras.joints.indexOf('forearm_l');
    const hand = body.extras.joints.indexOf('hand_l');
    const v = Array.from({ length: mesh.geometry.attributes.position.count }, (_, i) => i).find(
      (i) => mesh.geometry.attributes.skinIndex.getX(i) === hand
    )!;
    const at = () => mesh.getVertexPosition(v, new THREE.Vector3());
    const before = at();
    body.bones[forearm].rotation.x = -1;
    body.bones[0].updateMatrixWorld(true);
    expect(at().distanceTo(before)).toBeGreaterThan(0.1);
  });

  it('leaves clicks and bounds to the skin', () => {
    addSkeleton(body, model);
    show('bones');
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 1.2, 5), new THREE.Vector3(0, 0, -1));
    expect(ray.intersectObject(body.skeleton!.mesh)).toHaveLength(0);
    expect(body.skeleton!.mesh.boundingBox!.isEmpty()).toBe(true);
  });

  it('remembers the view when a figure is copied', () => {
    expect(cloneMannequinState({ ...createDefaultMannequinState(), view: 'bones' }).view).toBe('bones');
  });
});
