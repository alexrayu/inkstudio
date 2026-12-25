// Builds mannequin.glb and the two separate hands from MakeHuman's CC0 source data. No Blender needed.
// Usage: node tools/mannequin/build.mjs <path to makehuman/data> [output folder]
//
// Morph targets are the corners of a gender x age x muscle x weight grid. For a slider position the
// app multiplies the per-axis weights (they sum to 1), so combinations like "old + heavy" stay correct.
// Joints move with the shape: scene extras hold every joint's rest position and its shift per corner.
import fs from 'node:fs';
import path from 'node:path';

const [dataDir, outDir = path.join(import.meta.dirname, '../../public/models')] = process.argv.slice(2);
if (!dataDir) throw new Error('Pass the path to makehuman/data');
const read = (p) => fs.readFileSync(path.join(dataDir, p), 'utf8');

const SCALE = 0.1; // MakeHuman works in decimeters
const ARM_ANGLE = 8; // degrees away from straight down
const GENDERS = ['female', 'male'];
const AGES = ['child', 'young', 'old'];
const MUSCLES = ['minmuscle', 'averagemuscle', 'maxmuscle'];
const WEIGHTS = ['minweight', 'averageweight', 'maxweight'];
const RACES = ['african', 'asian', 'caucasian'];

// --- mesh: skin and eyes only, every other group is a helper ---
const base = [];
const faces = [];
let group = '';
for (const line of read('3dobjs/base.obj').split(/\r?\n/)) {
  const p = line.trim().split(/\s+/);
  if (p[0] === 'v') base.push(+p[1], +p[2], +p[3]);
  else if (p[0] === 'g') group = p[1];
  else if (p[0] === 'f' && ['body', 'helper-l-eye', 'helper-r-eye'].includes(group))
    faces.push(p.slice(1).map((s) => parseInt(s, 10) - 1));
}
const used = [...new Set(faces.flat())].sort((a, b) => a - b);
const newIndex = new Map(used.map((v, i) => [v, i]));
const tris = faces.flatMap((f) => {
  const q = f.map((v) => newIndex.get(v));
  return q.length === 4 && q[3] !== q[0] ? [q[0], q[1], q[2], q[0], q[2], q[3]] : q.slice(0, 3);
});

// --- skeleton: [name, parent, MakeHuman bone whose head is the joint] ---
const skel = JSON.parse(read('rigs/default.mhskel'));
const bones = [
  ['hips', null, 'spine05'],
  ['spine', 'hips', 'spine04'],
  ['chest', 'spine', 'spine02'],
  ['neck', 'chest', 'neck01'],
  ['head', 'neck', 'head'],
];
const FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky'];
for (const s of ['l', 'r']) {
  const S = s.toUpperCase();
  bones.push(
    [`clavicle_${s}`, 'chest', `clavicle.${S}`],
    [`upperarm_${s}`, `clavicle_${s}`, `upperarm01.${S}`],
    [`forearm_${s}`, `upperarm_${s}`, `lowerarm01.${S}`],
    [`hand_${s}`, `forearm_${s}`, `wrist.${S}`]
  );
  FINGERS.forEach((f, i) => {
    for (let j = 1; j <= 3; j++)
      bones.push([`${f}_0${j}_${s}`, j === 1 ? `hand_${s}` : `${f}_0${j - 1}_${s}`, `finger${i + 1}-${j}.${S}`]);
  });
  bones.push(
    [`thigh_${s}`, 'hips', `upperleg01.${S}`],
    [`shin_${s}`, `thigh_${s}`, `lowerleg01.${S}`],
    [`foot_${s}`, `shin_${s}`, `foot.${S}`],
    [`toe_${s}`, `foot_${s}`, `toe2-1.${S}`]
  );
}
const boneIndex = new Map(bones.map((b, i) => [b[0], i]));
const parentOf = bones.map((b) => (b[1] === null ? -1 : boneIndex.get(b[1])));
const jointVerts = bones.map((b) => skel.joints[skel.bones[b[2]].head]);

// Every MakeHuman bone hands its weights to the nearest ancestor we keep.
const owner = new Map(bones.map((b, i) => [b[2], i]));
for (const s of ['L', 'R']) {
  for (let i = 1; i <= 5; i++) owner.set(`toe${i}-1.${s}`, boneIndex.get(`toe_${s.toLowerCase()}`));
}
const ownerOf = (name) => {
  for (let n = name; n; n = skel.bones[n]?.parent) if (owner.has(n)) return owner.get(n);
  return 0;
};
const acc = used.map(() => new Map());
for (const [name, list] of Object.entries(JSON.parse(read('rigs/default_weights.mhw')).weights)) {
  const b = ownerOf(name);
  for (const [v, w] of list) {
    const i = newIndex.get(v);
    if (i !== undefined) acc[i].set(b, (acc[i].get(b) ?? 0) + w);
  }
}
const skinJ = new Uint8Array(used.length * 4);
const skinW = new Float32Array(used.length * 4);
acc.forEach((m, i) => {
  const top = [...m].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const sum = top.reduce((a, t) => a + t[1], 0);
  if (!(sum > 0)) throw new Error(`Vertex ${used[i]} has no bone`);
  top.forEach(([b, w], k) => {
    skinJ[i * 4 + k] = b;
    skinW[i * 4 + k] = w / sum;
  });
});

// --- shapes ---
const addTarget = (out, file, w) => {
  for (const line of read(`targets/macrodetails/${file}.target`).split(/\r?\n/)) {
    if (!line || line[0] === '#') continue;
    const p = line.trim().split(/\s+/);
    for (let k = 0; k < 3; k++) out[+p[0] * 3 + k] += w * +p[k + 1];
  }
};
const fullCorner = (g, a, m, w) => {
  const v = Float64Array.from(base);
  for (const r of RACES) addTarget(v, `${r}-${g}-${a}`, 1 / RACES.length);
  addTarget(v, `universal-${g}-${a}-${m}-${w}`, 1);
  return v;
};
const jointsOf = (v) =>
  jointVerts.map((ids) => [0, 1, 2].map((k) => ids.reduce((s, i) => s + v[i * 3 + k], 0) / ids.length));

const corners = [];
for (const g of GENDERS)
  for (const a of AGES)
    for (const m of MUSCLES)
      for (const w of WEIGHTS)
        corners.push({ name: `${g}-${a}-${m.replace('muscle', '')}-${w.replace('weight', '')}`, v: fullCorner(g, a, m, w) });
const REST = ['female-young-average-average', 'male-young-average-average'];
const mean = (list) => list[0].map((_, i) => list.reduce((s, l) => s + l[i], 0) / list.length);
const restFull = mean(corners.filter((c) => REST.includes(c.name)).map((c) => c.v));

// Lower the arms. The angle is the same for every corner, so shapes still blend linearly.
const restJ = jointsOf(restFull);
const armTurn = {};
for (const [s, sign] of [['l', 1], ['r', -1]]) {
  const a = restJ[boneIndex.get(`upperarm_${s}`)];
  const h = restJ[boneIndex.get(`hand_${s}`)];
  const now = Math.atan2(Math.abs(h[0] - a[0]), a[1] - h[1]);
  armTurn[s] = -sign * (now - (ARM_ANGLE * Math.PI) / 180);
}
const armSide = bones.map((_, i) => {
  for (let b = i; b >= 0; b = parentOf[b]) {
    if (bones[b][0] === 'upperarm_l') return 'l';
    if (bones[b][0] === 'upperarm_r') return 'r';
  }
  return null;
});
const turn = (p, c, ang) => {
  const [x, y] = [p[0] - c[0], p[1] - c[1]];
  return [c[0] + x * Math.cos(ang) - y * Math.sin(ang), c[1] + x * Math.sin(ang) + y * Math.cos(ang), p[2]];
};
const finish = (full) => {
  const joints = jointsOf(full);
  const pivot = { l: joints[boneIndex.get('upperarm_l')], r: joints[boneIndex.get('upperarm_r')] };
  const pos = new Float64Array(used.length * 3);
  used.forEach((v, i) => {
    const p = [full[v * 3], full[v * 3 + 1], full[v * 3 + 2]];
    for (let k = 0; k < 4; k++) {
      const w = skinW[i * 4 + k];
      if (!w) continue;
      const s = armSide[skinJ[i * 4 + k]];
      const q = s ? turn(p, pivot[s], armTurn[s]) : p;
      for (let c = 0; c < 3; c++) pos[i * 3 + c] += w * q[c];
    }
  });
  let floor = Infinity;
  for (let i = 1; i < pos.length; i += 3) floor = Math.min(floor, pos[i]);
  const place = (x, k) => (x - (k === 1 ? floor : 0)) * SCALE;
  return {
    pos: pos.map((x, i) => place(x, i % 3)),
    joints: joints.map((p, i) => (armSide[i] ? turn(p, pivot[armSide[i]], armTurn[armSide[i]]) : p).map(place)),
  };
};
const shaped = corners.map((c) => ({ name: c.name, ...finish(c.v) }));
const restShapes = shaped.filter((c) => REST.includes(c.name));
const restPos = mean(restShapes.map((c) => c.pos));
const restJoints = restShapes[0].joints.map((_, b) => mean(restShapes.map((c) => c.joints[b])));

function writeModel(file, model) {
  const { name, bones, parents, tris, skinJ, skinW, restPos, restJoints, shapes, rootRotation } = model;
  const normals = new Float32Array(restPos.length);
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t] * 3, tris[t + 1] * 3, tris[t + 2] * 3];
    const u = [0, 1, 2].map((k) => restPos[b + k] - restPos[a + k]);
    const v = [0, 1, 2].map((k) => restPos[c + k] - restPos[a + k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of [a, b, c]) for (let k = 0; k < 3; k++) normals[i + k] += n[k];
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    for (let k = 0; k < 3; k++) normals[i + k] /= l;
  }

  const chunks = [];
  let size = 0;
  const bufferViews = [];
  const accessors = [];
  const push = (arr, type, componentType, extra = {}) => {
    const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = Buffer.alloc((4 - (buf.length % 4)) % 4);
    const { target, ...rest } = extra;
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: buf.length, ...(target ? { target } : {}) });
    chunks.push(buf, pad);
    size += buf.length + pad.length;
    const n = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    accessors.push({ bufferView: bufferViews.length - 1, componentType, count: arr.length / n, type, ...rest });
    return accessors.length - 1;
  };
  const pushVec3 = (a) => {
    const f = Float32Array.from(a);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    f.forEach((x, i) => {
      min[i % 3] = Math.min(min[i % 3], x);
      max[i % 3] = Math.max(max[i % 3], x);
    });
    return push(f, 'VEC3', 5126, { target: 34962, min, max });
  };
  const primitive = {
    attributes: {
      POSITION: pushVec3(restPos),
      NORMAL: pushVec3(normals),
      JOINTS_0: push(skinJ, 'VEC4', 5121, { target: 34962 }),
      WEIGHTS_0: push(skinW, 'VEC4', 5126, { target: 34962 }),
    },
    indices: push(Uint16Array.from(tris), 'SCALAR', 5123, { target: 34963 }),
    material: 0,
    targets: shapes.map((c) => ({ POSITION: pushVec3(c.pos.map((x, i) => x - restPos[i])) })),
  };
  // Bones have no rest rotation, so an inverse bind matrix is just a shift.
  const ibm = new Float32Array(bones.length * 16);
  restJoints.forEach((p, b) => ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -p[0], -p[1], -p[2], 1], b * 16));
  const round = (x) => Math.round(x * 1e5) / 1e5;
  const FIRST_BONE = 2;
  const gltf = {
    asset: { version: '2.0', generator: 'Ink Studio mannequin builder', copyright: 'MakeHuman base mesh and targets, CC0 1.0' },
    scene: 0,
    scenes: [
      {
        nodes: [0],
        extras: {
          mannequin: {
            axes: { gender: GENDERS, age: AGES, muscle: ['min', 'average', 'max'], weight: ['min', 'average', 'max'] },
            joints: bones,
            restJoints: restJoints.map((p) => p.map(round)),
            jointShifts: Object.fromEntries(
              shapes.map((c) => [c.name, c.joints.map((p, b) => p.map((x, k) => round(x - restJoints[b][k])))])
            ),
          },
        },
      },
    ],
    nodes: [
      { name: `${name}Root`, children: [1, FIRST_BONE], ...(rootRotation ? { rotation: rootRotation } : {}) },
      { name, mesh: 0, skin: 0 },
      ...bones.map((bone, i) => {
        const children = bones.flatMap((_, j) => (parents[j] === i ? [j + FIRST_BONE] : []));
        const q = parents[i] < 0 ? [0, 0, 0] : restJoints[parents[i]];
        return { name: bone, translation: restJoints[i].map((x, k) => x - q[k]), ...(children.length ? { children } : {}) };
      }),
    ],
    meshes: [{ name, primitives: [primitive], weights: shapes.map(() => 0), extras: { targetNames: shapes.map((c) => c.name) } }],
    skins: [{ joints: bones.map((_, i) => i + FIRST_BONE), skeleton: FIRST_BONE, inverseBindMatrices: push(ibm, 'MAT4', 5126) }],
    materials: [{ name: 'Clay', pbrMetallicRoughness: { baseColorFactor: [0.69, 0.72, 0.77, 1], metallicFactor: 0, roughnessFactor: 0.6 } }],
    buffers: [{ byteLength: size }],
    bufferViews,
    accessors,
  };
  let json = Buffer.from(JSON.stringify(gltf));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const u32 = (...n) => Buffer.from(Uint32Array.from(n).buffer);
  const out = Buffer.concat([
    u32(0x46546c67, 2, 28 + json.length + size, json.length, 0x4e4f534a),
    json,
    u32(size, 0x004e4942),
    ...chunks,
  ]);
  fs.writeFileSync(path.join(outDir, file), out);
  console.log(`${file}: ${restPos.length / 3} vertices, ${bones.length} bones, ${(out.length / 1e6).toFixed(1)} MB`);
}

const boneNames = bones.map((b) => b[0]);
writeModel('mannequin.glb', {
  name: 'Mannequin',
  bones: boneNames,
  parents: parentOf,
  tris,
  skinJ,
  skinW,
  restPos,
  restJoints,
  shapes: shaped,
});

// --- separate hands: the same mesh cut through the forearm, wrist at the origin, fingers up ---
const CUT_ABOVE_WRIST = 0.07;
/** Turns a hanging hand upright: forearm straight down, fingers up, palm to the viewer. */
function uprightRotation(forearm, side) {
  const s = side === 'l' ? -1 : 1;
  // Half a turn around (1, 0, s) maps (x, y, z) to (s*z, -y, s*x)
  const [x, y, z] = [s * forearm[2], -forearm[1], s * forearm[0]];
  // Then the shortest turn that brings the forearm to (0, -1, 0)
  const l = Math.hypot(z, x, 1 - y);
  const [ax, az, aw] = [z / l, -x / l, (1 - y) / l];
  const h = Math.SQRT1_2;
  return [aw * h, az * h - ax * s * h, aw * s * h, -(ax * h + az * s * h)];
}
function buildHand(side) {
  const handBones = boneNames.filter((n) => n.endsWith(`_${side}`) && /^(forearm|hand|thumb|index|middle|ring|pinky)_/.test(n));
  const toLocal = new Map(handBones.map((n, i) => [boneIndex.get(n), i]));
  const armWeight = (v) => {
    let w = 0;
    for (let k = 0; k < 4; k++) if (toLocal.has(skinJ[v * 4 + k])) w += skinW[v * 4 + k];
    return w;
  };
  const wrist = restJoints[boneIndex.get(`hand_${side}`)];
  const elbow = restJoints[boneIndex.get(`forearm_${side}`)];
  const armLength = Math.hypot(...elbow.map((x, k) => x - wrist[k]));
  const axis = elbow.map((x, k) => (x - wrist[k]) / armLength);
  const above = (v) => axis.reduce((s, a, k) => s + a * (restPos[v * 3 + k] - wrist[k]), 0) - CUT_ABOVE_WRIST;

  // Every new vertex is a mix of old ones, so all shapes and weights are cut the same way
  const mixes = [];
  const seen = new Map();
  const vertex = (key, mix) => {
    if (!seen.has(key)) {
      seen.set(key, mixes.length);
      mixes.push(mix);
    }
    return seen.get(key);
  };
  const handTris = [];
  const rim = [];
  for (let t = 0; t < tris.length; t += 3) {
    const tri = [tris[t], tris[t + 1], tris[t + 2]];
    if (tri.some((v) => armWeight(v) < 0.5)) continue;
    const poly = [];
    const cut = [];
    for (let e = 0; e < 3; e++) {
      const [a, b] = [tri[e], tri[(e + 1) % 3]];
      const [da, db] = [above(a), above(b)];
      if (da <= 0) poly.push(vertex(`${a}`, [[a, 1]]));
      if (da <= 0 !== db <= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const w = above(lo) / (above(lo) - above(hi));
        const v = vertex(`${lo}-${hi}`, [[lo, 1 - w], [hi, w]]);
        poly.push(v);
        cut.push(v);
      }
    }
    for (let i = 2; i < poly.length; i++) handTris.push(poly[0], poly[i - 1], poly[i]);
    // The cut edge runs from the vertex leaving the hand to the one coming back in
    if (cut.length === 2) rim.push(above(tri[0]) <= 0 ? cut : [cut[1], cut[0]]);
  }
  const center = vertex('cap', rim.flatMap(([v]) => mixes[v].map(([i, w]) => [i, w / rim.length])));
  for (const [p, q] of rim) {
    // Own vertices, so the flat cap keeps a hard edge
    handTris.push(vertex(`cap${q}`, mixes[q]), vertex(`cap${p}`, mixes[p]), center);
  }

  const joints = new Uint8Array(mixes.length * 4);
  const weights = new Float32Array(mixes.length * 4);
  mixes.forEach((mix, i) => {
    const sum = new Map();
    for (const [v, w] of mix)
      for (let k = 0; k < 4; k++) {
        const b = toLocal.get(skinJ[v * 4 + k]) ?? 0;
        sum.set(b, (sum.get(b) ?? 0) + w * skinW[v * 4 + k]);
      }
    const top = [...sum].filter((e) => e[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 4);
    const total = top.reduce((a, e) => a + e[1], 0);
    top.forEach(([b, w], k) => {
      joints[i * 4 + k] = b;
      weights[i * 4 + k] = w / total;
    });
  });
  const cutShape = (pos, allJoints) => {
    const o = allJoints[boneIndex.get(`hand_${side}`)];
    return {
      pos: Float64Array.from(mixes.flatMap((mix) => [0, 1, 2].map((k) => mix.reduce((s, [v, w]) => s + w * pos[v * 3 + k], 0) - o[k]))),
      joints: handBones.map((n) => allJoints[boneIndex.get(n)].map((x, k) => x - o[k])),
    };
  };
  const rest = cutShape(restPos, restJoints);
  return {
    name: side === 'l' ? 'LeftHand' : 'RightHand',
    bones: handBones,
    parents: handBones.map((n) => toLocal.get(parentOf[boneIndex.get(n)]) ?? -1),
    tris: handTris,
    skinJ: joints,
    skinW: weights,
    restPos: rest.pos,
    restJoints: rest.joints,
    shapes: shaped.map((c) => ({ name: c.name, ...cutShape(c.pos, c.joints) })),
    rootRotation: uprightRotation(axis, side),
  };
}
writeModel('hand-left.glb', buildHand('l'));
writeModel('hand-right.glb', buildHand('r'));
