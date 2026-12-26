import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { FigureView, MannequinBody } from './mannequinBody';

/** Bones of the full figure, tied to skin vertices of the mannequin by tools/mannequin/skeleton.mjs */
export interface FigureSkeleton {
  mesh: THREE.SkinnedMesh;
  rest: Float32Array;
  /** Eight skin vertices per vertex and how much it follows each */
  ties: Uint16Array;
  tieWeights: Float32Array;
}

/** Positions of the skin and joints for some body sliders, both as shifts from the rest shape */
export interface FigureShift {
  skin: Float32Array;
  joints: THREE.Vector3[];
}

interface SkeletonModel {
  skinVertices: number;
  bones: THREE.Mesh;
}

export async function parseSkeleton(data: ArrayBuffer): Promise<SkeletonModel> {
  const { scene } = await new GLTFLoader().parseAsync(data, '');
  return {
    skinVertices: scene.userData.skeleton.skinVertices,
    bones: scene.getObjectByName('Bones') as THREE.Mesh,
  };
}

let loading: Promise<SkeletonModel> | null = null;

/** The file is only read when a figure first needs it, and then kept for the others. */
export function loadSkeleton(url: string): Promise<SkeletonModel> {
  loading ??= fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    })
    .then(parseSkeleton)
    .catch((err) => {
      loading = null;
      throw err;
    });
  return loading;
}

export function createSkeleton(body: MannequinBody, model: SkeletonModel): FigureSkeleton {
  if (model.skinVertices !== body.restPositions.length / 3) {
    throw new Error('skeleton.glb was built for another mannequin.glb');
  }
  const source = model.bones;
  const from = source.geometry.attributes;
  const rest = from.position.array as Float32Array;
  const count = from.position.count;
  const ties = new Uint16Array(count * 8);
  const tieWeights = new Float32Array(count * 8);
  for (let v = 0; v < count; v++) {
    for (let k = 0; k < 4; k++) {
      ties[v * 8 + k] = from._bind0.getComponent(v, k);
      ties[v * 8 + 4 + k] = from._bind1.getComponent(v, k);
      tieWeights[v * 8 + k] = from._bindw0.getComponent(v, k);
      tieWeights[v * 8 + 4 + k] = from._bindw1.getComponent(v, k);
    }
  }

  // Figures on the stage free their own geometry, so nothing in it is shared
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(rest.slice(), 3));
  geometry.setAttribute('skinIndex', from.skinIndex.clone());
  geometry.setAttribute('skinWeight', from.skinWeight.clone());
  geometry.setIndex(source.geometry.index!.clone());

  const material = (source.material as THREE.Material).clone();
  material.side = THREE.DoubleSide;
  const mesh = new THREE.SkinnedMesh(geometry, material);
  mesh.name = source.name;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.visible = false;
  mesh.userData = { origGeometry: geometry, origMaterial: material, hasCustomMaterial: true, isSkeleton: true };
  // Clicks, bounds, and framing go by the skin, which stays in place when it is hidden
  mesh.raycast = () => {};
  mesh.boundingBox = new THREE.Box3();
  mesh.frustumCulled = false;
  body.mesh.parent!.add(mesh);
  mesh.position.copy(body.mesh.position);
  mesh.quaternion.copy(body.mesh.quaternion);
  mesh.scale.copy(body.mesh.scale);
  mesh.updateMatrixWorld(true);
  mesh.bind(body.mesh.skeleton, body.mesh.bindMatrix);
  return { mesh, rest, ties, tieWeights };
}

/**
 * Moves the bones with the body. `follow` is the shape it takes, and `target` the one the joints are in:
 * a heavy body shifts the joints but doesn't make the bones thicker.
 */
export function shapeSkeleton(skeleton: FigureSkeleton, follow: FigureShift, target: FigureShift): void {
  const { rest, ties, tieWeights } = skeleton;
  const { position, skinIndex, skinWeight } = skeleton.mesh.geometry.attributes;
  const out = position.array as Float32Array;
  const jointShift = target.joints.map((p, i) => p.clone().sub(follow.joints[i]));
  for (let v = 0; v < position.count; v++) {
    let [x, y, z] = [rest[v * 3], rest[v * 3 + 1], rest[v * 3 + 2]];
    for (let k = v * 8; k < v * 8 + 8; k++) {
      const w = tieWeights[k];
      const s = ties[k] * 3;
      x += w * follow.skin[s];
      y += w * follow.skin[s + 1];
      z += w * follow.skin[s + 2];
    }
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(v, k);
      if (!w) continue;
      const d = jointShift[skinIndex.getComponent(v, k)];
      x += w * d.x;
      y += w * d.y;
      z += w * d.z;
    }
    out[v * 3] = x;
    out[v * 3 + 1] = y;
    out[v * 3 + 2] = z;
  }
  position.needsUpdate = true;
  skeleton.mesh.geometry.computeVertexNormals();
}

/** Until the bones are loaded, the skin stays. */
export function showSkinOrBones(body: MannequinBody, view: FigureView): void {
  const { skeleton } = body;
  body.mesh.visible = view === 'skin' || !skeleton;
  if (skeleton) skeleton.mesh.visible = view !== 'skin';
}
