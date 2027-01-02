// Seated people: clips, lean, two-bone IK, grip, gaze, blink, and the hand timelines.
// Imports three by path so node can load the pure functions for tests.
import * as THREE from './vendor/three/three.module.js';

// ---------------------------------------------------------------- pure geometry

/** Elbow and reachable wrist for shoulder S, target T, bone lengths a and b. Arrays in, arrays out. */
export function solveArm(S, T, a, b, pole) {
  const sub = (x, y) => [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
  const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
  const scale = (x, k) => [x[0] * k, x[1] * k, x[2] * k];
  const add = (x, y) => [x[0] + y[0], x[1] + y[1], x[2] + y[2]];
  const unit = (x) => { const l = Math.hypot(...x); return l > 1e-9 ? scale(x, 1 / l) : null; };
  const to = sub(T, S);
  const dir = unit(to) || [0, -1, 0];
  const d = Math.min(Math.max(Math.hypot(...to), Math.abs(a - b) + 1e-4), (a + b) * 0.9995);
  const h = (a * a - b * b + d * d) / (2 * d);
  const r = Math.sqrt(Math.max(0, a * a - h * h));
  const side = unit(sub(pole, scale(dir, dot(pole, dir))))
    || unit(sub([0, 0, 1], scale(dir, dir[2]))) || [1, 0, 0];
  return { elbow: add(add(S, scale(dir, h)), scale(side, r)), wrist: add(S, scale(dir, d)) };
}

/**
 * Smallest vertical field of view (degrees) and its pitch (radians, negative is down) that keeps
 * every point inside the frame of a camera at eye looking along dirZ, with a margin.
 */
export function fitView(eye, points, aspect, dirZ = -1, margin = 1.04) {
  const need = (pitch) => {
    const c = Math.cos(pitch), s = Math.sin(pitch);
    let worst = 0;
    for (const p of points) {
      const ahead = (p[2] - eye[2]) * dirZ, up = p[1] - eye[1], side = p[0] - eye[0];
      const depth = ahead * c + up * s, v = up * c - ahead * s;
      if (depth <= 0.02) return Infinity;
      worst = Math.max(worst, Math.abs(v / depth), Math.abs(side / depth) / aspect);
    }
    return worst;
  };
  let lo = -1.3, hi = 0;
  for (let i = 0; i < 48; i++) {
    const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3;
    if (need(a) <= need(b)) hi = b; else lo = a;
  }
  // when width decides the zoom, many pitches fit: take the one that centres the points vertically
  const t = need((lo + hi) / 2);
  let pitch = (lo + hi) / 2;
  let top = -Infinity, bottom = Infinity;
  for (const p of points) {
    const a = Math.atan2(p[1] - eye[1], (p[2] - eye[2]) * dirZ);
    top = Math.max(top, a);
    bottom = Math.min(bottom, a);
  }
  const mid = (top + bottom) / 2;
  if (need(mid) <= t * 1.02) pitch = mid;
  return { pitch, fov: (2 * Math.atan(need(pitch) * margin) * 180) / Math.PI };
}

// metres; side is +1 for the seat at +z and -1 for the seat at -z
export const BOARD = { square: 0.057888, half: 0.277, top: 0.7774 };
export const SEAT = { eyeY: 1.36, eyeZ: 0.65, nearZ: 0.52, farZ: 0.66 };
export const clockAt = (side, portrait) => (portrait ? [0.335, 0.76, -0.2 * side] : [0.39, 0.76, 0]);

// After a hit, in seconds. `slap` and `punch`: how long the mark and the cross face hold before easing off
// over `fade`; a rub that runs longer holds them until it ends, and nothing outlasts 8 s. The rub starts
// `waiting` after the blow, or `thinking` if it is that person's turn, and never after `latest`.
export const STING = { slap: 4, punch: 6, fade: 1, waiting: 1.1, thinking: 2, latest: 4.5, up: 0.5, back: 0.55, rub: 2.5, end: 7 };

/** Everything the seated view must show: 64 squares, far pieces, the clock, the opponent's face. */
export function framePoints(side, portrait) {
  const e = 4 * BOARD.square, c = clockAt(side, portrait);
  const points = [];
  for (const x of [-e, e]) for (const z of [-e, e]) points.push([x, BOARD.top, z]);
  for (const x of [-e, e]) points.push([x, BOARD.top + 0.095, -side * e]);
  for (const x of [-0.045, 0.045]) for (const z of [-0.098, 0.098]) points.push([c[0] + x, c[1] + 0.075, c[2] + z]);
  points.push([0, 1.41, -side * 0.52], [0, 1.22, -side * 0.46]);
  if (!portrait) points.push([-0.17, 0.79, side * 0.37], [0.17, 0.79, side * 0.37]);
  return points;
}

const START = { p: 8, n: 2, b: 2, r: 2, q: 1, k: 1 };

/**
 * What stands beside the board, from the position and the capture lists alone, so a refresh or a
 * resync rebuilds the same table. `captured` is game.state().captured: types taken BY each colour.
 */
export function arrange(board, captured) {
  const out = { rows: { w: [], b: [] }, aside: { w: 0, b: 0 }, spare: { w: true, b: true } };
  for (const colour of ['w', 'b']) {
    const taker = colour === 'w' ? 'b' : 'w';
    const on = {};
    for (const m of board) if (m.color === colour) on[m.type] = (on[m.type] || 0) + 1;
    // without a capture list, whatever is missing from a full army was taken
    const list = captured?.[taker] || Object.entries(START).flatMap(([t, n]) => Array(Math.max(0, n - (on[t] || 0))).fill(t));
    const took = {};
    for (const t of list) took[t] = (took[t] || 0) + 1;
    // more of a kind than an army starts with means a taken man went back onto the board as a promotion;
    // it leaves a gap, as it did on the table
    const reused = {};
    for (const t of Object.keys(took)) reused[t] = clamp((on[t] || 0) + took[t] - START[t], 0, took[t]);
    for (const t of list) out.rows[taker].push(reused[t] > 0 && reused[t]-- ? null : t);
    out.aside[colour] = Math.max(0, START.p - (on.p || 0) - (took.p || 0));
    const queens = (on.q || 0) + out.rows[taker].filter((t) => t === 'q').length;
    out.spare[colour] = queens <= 1;
  }
  return out;
}

const MAX_STRETCH = 1.35;
const TABLE = 0.76; // table top
export const minJerk = (u) => u * u * u * (10 + u * (6 * u - 15));
const clamp = THREE.MathUtils.clamp;
const smooth = (a, b, x) => THREE.MathUtils.smoothstep(x, a, b);

// ---------------------------------------------------------------- scratch objects
const V = () => new THREE.Vector3();
const Q = () => new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const _a = V(), _b = V(), _c = V(), _d = V(), _e = V(), _f = V();
const _q = Q(), _r = Q(), _s = Q();
const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4();

/** Quaternion whose x is `a` (made orthogonal to y) and y is `y`. */
function basis(y, a, out) {
  const by = _d.copy(y).normalize();
  const bx = _e.copy(a).addScaledVector(by, -a.dot(by)).normalize();
  const bz = _f.crossVectors(bx, by);
  return out.setFromRotationMatrix(_m.makeBasis(bx, by, bz));
}

function worldQuat(o, out) {
  o.updateWorldMatrix(true, false);
  o.matrixWorld.decompose(_a, out, _b);
  return out;
}
const worldPos = (o, out) => { o.updateWorldMatrix(true, false); return out.setFromMatrixPosition(o.matrixWorld); };

/** Rotate a bone by a world-space quaternion. */
function turnWorld(bone, dq) {
  const parent = worldQuat(bone.parent, _r);
  bone.quaternion.premultiply(_s.copy(parent).invert().multiply(dq).multiply(parent));
}
function setWorldQuat(bone, q) {
  bone.quaternion.copy(worldQuat(bone.parent, _r).invert().multiply(q));
}
/** Turn `bone` so that the joint at `child` points at `to`. */
function aim(bone, child, to) {
  const from = worldPos(bone, _c);
  const cur = worldPos(child, _d).sub(from).normalize();
  const next = _e.copy(to).sub(from).normalize();
  turnWorld(bone, _q.setFromUnitVectors(cur, next));
}

const FINGERS = ['0', '01', '02', '1', '11', '12', '2', '21', '22', '3', '31', '32', '4', '41', '42'];
// index, middle, ring, little: relaxed, curling a little more toward the little finger
const REST_CURL = [[9, 14, 9], [12, 18, 11], [15, 22, 13], [19, 26, 15]];
const rad = THREE.MathUtils.degToRad;

// where the two hands meet, and the line each one's fingers take through it (near seat; far is opposite)
const SHAKE_AT = new THREE.Vector3(0, 0.965, 0.05);
const SHAKE_DIR = new THREE.Vector3(-0.42, 0, -1).normalize(), SHAKE_PALM = new THREE.Vector3(-1, 0, 0.42).normalize();
const SHAKE_DIP = 0.25; // both hands point a little down, so each one's fingers pass under the other's palm
const CELL = 0.012;

/** A lookup, over a posed hand's skin, of how far a point is outside (+) or inside (-) it. */
function solid(points, tris) {
  const faces = new Map(), grid = new Map(), box = new THREE.Box3();
  const key = (x, y, z) => ((x + 512) * 1024 + y + 512) * 1024 + z + 512; // numbers: this is asked millions of times
  for (let i = 0; i < tris.length; i += 3) {
    const face = new THREE.Triangle(points[tris[i]], points[tris[i + 1]], points[tris[i + 2]]);
    face.n = face.getNormal(new THREE.Vector3());
    for (let k = 0; k < 3; k++) {
      const v = tris[i + k];
      if (!faces.has(v)) faces.set(v, []);
      faces.get(v).push(face);
    }
  }
  for (const v of faces.keys()) {
    const p = points[v], k = key(Math.floor(p.x / CELL), Math.floor(p.y / CELL), Math.floor(p.z / CELL));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(v);
    box.expandByPoint(p);
  }
  box.expandByScalar(CELL);
  const on = new THREE.Vector3(), off = new THREE.Vector3();
  return (q) => {
    if (!box.containsPoint(q)) return CELL;
    const x = Math.floor(q.x / CELL), y = Math.floor(q.y / CELL), z = Math.floor(q.z / CELL);
    let best = CELL * CELL, at = -1;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
      const cell = grid.get(key(x + i, y + j, z + k));
      if (!cell) continue;
      for (const v of cell) {
        const d = q.distanceToSquared(points[v]);
        if (d < best) { best = d; at = v; }
      }
    }
    if (at < 0) return CELL;
    let dist = CELL, sign = 1;
    for (const face of faces.get(at)) {
      face.closestPointToPoint(q, on);
      const d = on.distanceTo(q);
      if (d < dist - 1e-7) { dist = d; sign = off.subVectors(q, on).dot(face.n) < 0 ? -1 : 1; }
    }
    return sign * dist;
  };
}

/**
 * The clasp for this pair of hands, solved on their own skin so that any two people fit: the webs
 * between thumb and finger meet, the palms just touch, then fingers and thumbs close until they do.
 */
export function solveShake(a, b) {
  if (a.clasps.has(b)) return a.clasps.get(b);
  const press = -0.0005; // skin gives this much
  const sides = [a, b].map((rig, n) => {
    const sign = n ? -1 : 1, dir = SHAKE_DIR.clone().multiplyScalar(sign).setY(-SHAKE_DIP).normalize(), palm = SHAKE_PALM.clone().multiplyScalar(sign);
    const skin = rig.collectSkin();
    const open = rig.curl([8, 8, 5, 10, 10, 6, 12, 12, 8, 14, 14, 10], [-22, -6, 0]);
    const wrap = rig.curl([72, 80, 55, 78, 85, 60, 80, 85, 60, 80, 85, 60], [-22, -6, 0]);
    const pose = open.map((q) => q.clone());
    const quat = rig.orient(rig.fLocal, rig.nLocal, dir, palm, new THREE.Quaternion());
    const scale = rig.hand.getWorldScale(new THREE.Vector3()).x;
    rig.apply(open);
    rig.hand.updateWorldMatrix(true, true);
    const web = worldPos(rig.fingers[1], V()).add(worldPos(rig.fingers[3], V())).multiplyScalar(0.5);
    rig.hand.worldToLocal(web).multiplyScalar(scale).applyQuaternion(quat);
    return { rig, skin, open, wrap, pose, quat, dir, palm, scale, wrist: SHAKE_AT.clone().sub(web), points: [] };
  });
  const place = (h, only) => {
    h.rig.apply(h.pose);
    h.rig.hand.updateWorldMatrix(true, true);
    const inv = _m2.copy(h.rig.hand.matrixWorld).invert(), mesh = h.skin.mesh;
    for (const i of only) {
      mesh.getVertexPosition(h.skin.ids[i], (h.points[i] ||= V())).applyMatrix4(mesh.matrixWorld).applyMatrix4(inv);
      h.points[i].multiplyScalar(h.scale).applyQuaternion(h.quat).add(h.wrist);
    }
  };
  const all = (h) => h.skin.ids.map((_, i) => i);
  const [A, B] = sides;
  place(A, all(A));
  place(B, all(B));
  // palms: move apart along the palm normal until the heels of the hands and the first knuckles only just press
  {
    const core = (h) => (v) => h.skin.finger[v] < 0 || (h.skin.finger[v] === 1 && h.skin.joint[v] === 0);
    const faces = (h) => h.skin.tris.filter((_, i) => [0, 1, 2].every((k) => core(h)(h.skin.tris[i - (i % 3) + k])));
    const inB = solid(B.points, faces(B)), inA = solid(A.points, faces(A)), q = V();
    const ofA = all(A).filter(core(A)), ofB = all(B).filter(core(B));
    let lo = -0.01, hi = 0.06;
    for (let n = 0; n < 12; n++) {
      const gap = (lo + hi) / 2; // A stands off by `gap`, which is the same as B standing off the other way
      if (ofA.some((i) => inB(q.copy(A.points[i]).addScaledVector(A.palm, -gap)) < press) || ofB.some((i) => inA(q.copy(B.points[i]).addScaledVector(A.palm, gap)) < press)) lo = gap;
      else hi = gap;
    }
    A.wrist.addScaledVector(A.palm, -hi / 2);
    B.wrist.addScaledVector(B.palm, -hi / 2);
    place(A, all(A));
    place(B, all(B));
  }
  // how far the two skins are into each other round `set`: its points in the other hand, and the other's in it
  const least = (h, set, other, o) => {
    place(h, set);
    let low = CELL;
    // the first point too deep settles it
    for (const i of set) if ((low = Math.min(low, other(h.points[i]))) < press) return low;
    if (!set.tris) {
      const moved = new Set(set);
      set.tris = [];
      for (let i = 0; i < h.skin.tris.length; i += 3) {
        const t = h.skin.tris.slice(i, i + 3);
        if (t.every((v) => moved.has(v))) set.tris.push(...t);
      }
    }
    const mine = solid(h.points, set.tris);
    for (const q of o.points) if ((low = Math.min(low, mine(q))) < press) return low;
    return low;
  };
  // fingers, one joint at a time from the knuckle out: close until the skin meets the other hand
  for (let f = 1; f <= 4; f++) {
    for (const [h, o] of [[A, B], [B, A]]) {
      const other = solid(o.points, o.skin.tris);
      for (let j = 0; j < 3; j++) {
        const i = f * 3 + j;
        const set = all(h).filter((v) => h.skin.finger[v] === f && h.skin.joint[v] >= j);
        let lo = -0.6, hi = 1; // a finger that starts inside the other hand is bent back out of it
        for (let n = 0; n < 8; n++) {
          const t = (lo + hi) / 2;
          h.pose[i].slerpQuaternions(h.open[i], h.wrap[i], t);
          if (least(h, set, other, o) < press) hi = t; else lo = t;
        }
        h.pose[i].slerpQuaternions(h.open[i], h.wrap[i], lo);
        place(h, set);
      }
    }
  }
  // thumbs: over the top and down the back of the other hand
  for (const [h, o] of [[A, B], [B, A]]) {
    const other = solid(o.points, o.skin.tris), rig = h.rig;
    const set = all(h).filter((v) => h.skin.finger[v] === 0), tip = set.filter((v) => h.skin.joint[v] === 2);
    const set3 = (p) => {
      h.pose[0].copy(rig.bind[0]);
      for (let k = 0; k < 2; k++) h.pose[0].multiply(_q.setFromAxisAngle(rig.thumbAxes[k + 1], rad(p[k])));
      for (let k = 1; k < 3; k++) h.pose[k].copy(rig.bind[k]).multiply(_q.setFromAxisAngle(rig.flex[k], rad(p[2])));
    };
    let best = Infinity, pick = [0, 0, 0];
    const rate = (x, y, z) => {
      set3([x, y, z]);
      const low = least(h, set, other, o);
      let near = CELL, over = 0;
      for (const v of tip) { near = Math.min(near, other(h.points[v])); over += h.points[v].dot(h.palm) / tip.length; }
      const cost = (low < press ? 100 * (press - low) + 1 : 0) + Math.abs(near) - 0.4 * Math.min(0.03, over - SHAKE_AT.dot(h.palm));
      if (cost < best) { best = cost; pick = [x, y, z]; }
    };
    for (let x = -60; x <= 60; x += 12) for (let y = -48; y <= 48; y += 16) for (let z = 0; z <= 48; z += 16) rate(x, y, z);
    for (const step of [6, 3]) { // then closer in round the best, so the pad lands on the skin
      const [x, y, z] = pick;
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) rate(x + i * step, y + j * step, z + k * step);
    }
    set3(pick);
    place(h, set);
  }
  const clasp = sides.map(({ wrist, quat, pose, open, dir }) => ({ wrist, quat, pose, open, dir }));
  for (const s of sides) s.rig.apply(s.rig.rest);
  a.clasps.set(b, clasp);
  return clasp;
}

/** One hand: bind-pose frames, finger poses, and the grip solved on its own skin. */
class HandRig {
  constructor(person, S) {
    this.person = person;
    this.S = S; // 'R' | 'L'
    const bone = (n) => person.bone(`${S}_${n}`);
    this.upper = bone('UpperArm');
    this.fore = bone('Forearm');
    this.hand = bone('Hand');
    this.fingers = FINGERS.map((n) => bone(`Finger${n}`));
    this.restFore = this.fore.position.clone();
    this.restHand = this.hand.position.clone();
    this.a = worldPos(this.upper, V()).distanceTo(worldPos(this.fore, V()));
    this.b = worldPos(this.fore, V()).distanceTo(worldPos(this.hand, V()));

    // hand-local frame at bind: finger direction and palm normal
    const hp = worldPos(this.hand, V()), hq = worldQuat(this.hand, Q());
    const at = (i) => worldPos(this.fingers[i], V());
    const f = at(6).sub(hp).normalize();
    const lateral = at(3).sub(at(12));
    const n = V().crossVectors(lateral, f).normalize();
    if (S === 'L') n.negate();
    const inv = hq.clone().invert();
    this.fLocal = f.clone().applyQuaternion(inv);
    this.nLocal = n.clone().applyQuaternion(inv);
    this.lLocal = lateral.normalize().applyQuaternion(inv);
    this.knuckle = at(3).add(at(6)).add(at(9)).add(at(12)).multiplyScalar(0.25).sub(hp).applyQuaternion(inv); // metres, hand frame

    // per finger joint: bind rotation, flex axis and spread axis in the joint's own frame
    const pinkyBase = at(12);
    this.bind = [];
    this.flex = [];
    this.spread = [];
    this.fingers.forEach((b, i) => {
      const q = worldQuat(b, Q()), p = worldPos(b, V());
      const child = b.children.find((c) => c.isBone);
      const d = child ? worldPos(child, V()).sub(p) : p.clone().sub(worldPos(b.parent, V()));
      const toward = i < 3 ? pinkyBase.clone().sub(p).normalize().add(n).normalize() : n;
      const axis = V().crossVectors(d, toward).normalize();
      const qi = q.clone().invert();
      this.bind.push(b.quaternion.clone());
      this.flex.push(axis.applyQuaternion(qi));
      this.spread.push(n.clone().applyQuaternion(qi));
    });
    this.thumbAxes = [f, lateral.clone().normalize(), n].map((v) =>
      v.clone().applyQuaternion(worldQuat(this.fingers[0], Q()).invert()));

    this.pads = this.collectPads();
    this.rest = this.curl(REST_CURL.flatMap((c, i) => c.map((a) => a + (S === 'L' ? [3, -2, 2, -3][i] : 0))), [4, 8, 10]);
    this.press = this.curl([14, 16, 10, 18, 20, 12, 36, 42, 26, 42, 48, 30], [18, 14, 10]);
    this.open = this.curl([-5, -2, 0, -4, -2, 0, -3, 0, 0, 0, 2, 1], [-24, -10, -4]); // flat, thumb back: clear of the face
    this.slap = this.flat(f, lateral, n);
    this.shake = this.curl([22, 18, 8, 28, 22, 10, 34, 26, 12, 38, 28, 14], [2, 4, 4]);
    this.fist = this.curl([74, 92, 62, 80, 96, 64, 84, 96, 62, 86, 94, 60], [6, 34, 46]); // thumb folded over
    this.pinches = new Map();
    this.clasps = new WeakMap(); // the other hand -> the clasp; a person who leaves is not kept alive
    this.pressSocket = this.tipOf(this.press, 3);
  }

  /** curls = [index, middle, ring, pinky] x [base, mid, tip] degrees; thumb = 3 angles. */
  curl(curls, thumb) {
    return this.bind.map((q, i) => {
      const angle = i < 3 ? thumb[i] : curls[i - 3];
      return q.clone().multiply(Q().setFromAxisAngle(this.flex[i], rad(angle)));
    });
  }

  /**
   * An open hand as it meets a cheek: joints all but straight, the fingers side by side and the thumb
   * lying beside them. `f`, `lateral` and `n` are the finger, thumb-side and palm directions at bind.
   */
  flat(f, lateral, n) {
    const pose = this.bind.map((q) => q.clone());
    // biped finger bones run along their own x, so a joint left at identity is straight
    for (let i = 1; i < 15; i++) if (i % 3) pose[i].setFromAxisAngle(this.flex[i], rad(i % 3 === 1 ? 7 : 5));
    const side = lateral.clone().projectOnPlane(f).normalize();
    const aim = (i, to) => { // base joints, turned from where they sit at bind
      const now = worldPos(this.fingers[i + 1], V()).sub(worldPos(this.fingers[i], V())).normalize();
      const frame = worldQuat(this.fingers[i].parent, Q());
      pose[i].premultiply(frame.clone().invert().multiply(Q().setFromUnitVectors(now, to.normalize())).multiply(frame));
    };
    for (const [i, fan] of [[3, 0.05], [6, 0], [9, -0.04], [12, -0.09]]) aim(i, f.clone().addScaledVector(n, 0.07).addScaledVector(side, fan));
    aim(0, f.clone().multiplyScalar(0.9).addScaledVector(side, 0.34).addScaledVector(n, 0.02));
    return pose;
  }

  apply(pose) {
    for (let i = 0; i < 15; i++) this.fingers[i].quaternion.copy(pose[i]);
  }

  /** Skin vertices near each fingertip, stored in their distal bone's frame. */
  collectPads() {
    const distal = [2, 5, 8, 11, 14];
    const pads = distal.map(() => []);
    for (const mesh of this.person.meshes) {
      const { skinIndex, skinWeight, position } = mesh.geometry.attributes;
      const wanted = distal.map((i) => mesh.skeleton.bones.indexOf(this.fingers[i]));
      mesh.updateWorldMatrix(true, false);
      for (let v = 0; v < position.count; v++) {
        for (let k = 0; k < 4; k++) {
          if (skinWeight.getComponent(v, k) < 0.5) continue;
          const f = wanted.indexOf(skinIndex.getComponent(v, k));
          if (f < 0) continue;
          const p = mesh.getVertexPosition(v, V()).applyMatrix4(mesh.matrixWorld);
          const bone = this.fingers[distal[f]];
          bone.updateWorldMatrix(true, false);
          pads[f].push(p.applyMatrix4(_m2.copy(bone.matrixWorld).invert()));
        }
      }
    }
    return pads;
  }

  padWorld(f, out) {
    const bone = this.fingers[[2, 5, 8, 11, 14][f]];
    bone.updateWorldMatrix(true, false);
    for (let i = 0; i < this.pads[f].length; i++) (out[i] ||= V()).copy(this.pads[f][i]).applyMatrix4(bone.matrixWorld);
    return out;
  }

  /** This hand's own skin: which vertices, which finger and joint moves each (-1: the palm), its triangles. */
  collectSkin() {
    const mesh = this.person.parts.arms;
    const { skinIndex, skinWeight, position } = mesh.geometry.attributes, index = mesh.geometry.index;
    const bones = mesh.skeleton.bones;
    const mine = new Map(this.fingers.map((b, i) => [bones.indexOf(b), i]));
    mine.set(bones.indexOf(this.hand), -1);
    const ids = [], finger = [], joint = [], at = new Map();
    for (let v = 0; v < position.count; v++) {
      let total = 0, most = 0, bone = -1;
      for (let k = 0; k < 4; k++) {
        const i = mine.get(skinIndex.getComponent(v, k)), w = skinWeight.getComponent(v, k);
        if (i === undefined) continue;
        total += w;
        if (w > most) { most = w; bone = i; }
      }
      if (total < 0.5) continue;
      at.set(v, ids.length);
      ids.push(v);
      finger.push(bone < 0 ? -1 : Math.floor(bone / 3));
      joint.push(bone < 0 ? 0 : bone % 3);
    }
    const tris = [];
    for (let i = 0; i < index.count; i += 3) {
      const t = [0, 1, 2].map((k) => at.get(index.getX(i + k)));
      if (t.every((v) => v !== undefined)) tris.push(...t);
    }
    return { mesh, ids, finger, joint, tris };
  }

  /** Fingertip point of a pose in hand-local space. */
  tipOf(pose, finger) {
    this.apply(pose);
    const hq = worldQuat(this.hand, Q());
    const dir = this.fLocal.clone().applyQuaternion(hq);
    const pts = this.padWorld(finger === 3 ? 1 : 0, []);
    pts.sort((a, b) => b.dot(dir) - a.dot(dir));
    const c = V();
    const n = Math.min(6, pts.length);
    for (let i = 0; i < n; i++) c.addScaledVector(pts[i], 1 / n);
    this.hand.updateWorldMatrix(true, false);
    return this.hand.worldToLocal(c);
  }

  /**
   * Thumb and index pads on opposite sides of a turned shaft of radius r.
   * Coordinate descent over eight joint angles, measured on the skin itself.
   */
  pinch(r) {
    const key = Math.round(r * 1e4);
    if (this.pinches.has(key)) return this.pinches.get(key);
    const thumbPts = [], indexPts = [], midPts = [];
    const pose = this.curl([0, 0, 0, 40, 48, 30, 52, 62, 38, 56, 66, 40], [0, 0, 0]);
    const hq = worldQuat(this.hand, Q()), hp = worldPos(this.hand, V());
    const f = this.fLocal.clone().applyQuaternion(hq), n = this.nLocal.clone().applyQuaternion(hq);
    // thumb to fingers: across the palm and a little forward, so the thumb sits near-left of the man
    const across = this.lLocal.clone().applyQuaternion(hq).negate().addScaledVector(f, 0.35).normalize();
    const build = (p) => {
      for (let i = 0; i < 15; i++) if (i < 6) pose[i].copy(this.bind[i]);
      for (let k = 0; k < 3; k++) pose[0].multiply(_q.setFromAxisAngle(this.thumbAxes[k], p[k]));
      pose[1].multiply(_q.setFromAxisAngle(this.flex[1], p[3]));
      pose[2].multiply(_q.setFromAxisAngle(this.flex[2], p[4]));
      pose[3].multiply(_q.setFromAxisAngle(this.flex[3], p[5])).multiply(_q.setFromAxisAngle(this.spread[3], p[6]));
      pose[4].multiply(_q.setFromAxisAngle(this.flex[4], p[7]));
      pose[5].multiply(_q.setFromAxisAngle(this.flex[5], p[7] * 0.6));
      this.apply(pose);
    };
    const mid = V(), axis = V(), s = V(), t = V(), ti = V(), ii = V();
    const measure = () => {
      this.padWorld(0, thumbPts);
      this.padWorld(1, indexPts);
      let best = Infinity;
      for (let i = 0; i < this.pads[0].length; i++) {
        for (let j = 0; j < this.pads[1].length; j++) {
          const d = thumbPts[i].distanceToSquared(indexPts[j]);
          if (d < best) { best = d; ti.copy(thumbPts[i]); ii.copy(indexPts[j]); }
        }
      }
      mid.addVectors(ti, ii).multiplyScalar(0.5);
      axis.subVectors(ii, ti).normalize();
      s.subVectors(mid, hp);
      return Math.sqrt(best);
    };
    const prior = [0.3, 0.2, 0.25, 0.25, 0.2, 0.6, 0, 0.55];
    const cost = (p) => {
      build(p);
      const gap = measure();
      let c = ((gap - 2 * r + 0.0004) / 0.0012) ** 2;
      c += ((s.dot(f) - 0.09) / 0.022) ** 2 + ((s.dot(n) - 0.062) / 0.022) ** 2;
      c += (1 - axis.dot(across)) / 0.02;
      this.padWorld(2, midPts);
      t.copy(s).addScaledVector(axis, -axis.dot(s)).normalize(); // from wrist through the grip
      for (let i = 0; i < this.pads[2].length; i++) {
        const rel = midPts[i].sub(mid);
        const off = rel.addScaledVector(t, -rel.dot(t)).length();
        if (off < r + 0.008) c += ((r + 0.008 - off) / 0.004) ** 2 / this.pads[2].length;
      }
      for (let i = 0; i < p.length; i++) c += 0.25 * (p[i] - prior[i]) ** 2;
      return c;
    };
    const p = prior.slice();
    let best = cost(p);
    for (let step = 0.5; step > 0.004; step *= 0.62) {
      for (let pass = 0; pass < 4; pass++) {
        let moved = false;
        for (let i = 0; i < p.length; i++) {
          for (const sign of [1, -1]) {
            const was = p[i];
            p[i] = was + sign * step;
            const c = cost(p);
            if (c < best - 1e-6) { best = c; moved = true; break; }
            p[i] = was;
          }
        }
        if (!moved) break;
      }
    }
    build(p);
    const gap = measure();
    const inv = worldQuat(this.hand, _q).clone().invert();
    this.hand.updateWorldMatrix(true, false);
    const out = {
      pose: pose.map((q) => q.clone()),
      socket: this.hand.worldToLocal(mid.clone()),
      axis: axis.clone().applyQuaternion(inv),
      error: gap - 2 * r,
    };
    this.pinches.set(key, out);
    this.apply(this.rest);
    return out;
  }

  /** Hand rotation that sends local `dir` to world `dirW` with local `side` toward `sideW`. */
  orient(dir, side, dirW, sideW, out) {
    basis(dir, side, _s);
    basis(dirW, sideW, out);
    return out.multiply(_s.invert());
  }
}

// ---------------------------------------------------------------- person

export class Person {
  /**
   * @param gltf loaded avatar  @param opts {fwdZ, z, hand: 'R'|'L', restZ, pelvisZ}
   */
  constructor(gltf, { fwdZ, z, hand, restZ, rest, face, reducedMotion }) {
    this.reducedMotion = reducedMotion;
    this.spread = rest; // where the hands lie when this person is the one looked at
    this.fwd = V().set(0, 0, fwdZ);
    this.right = V().crossVectors(this.fwd, UP);
    this.leanAxis = V().crossVectors(UP, this.fwd);
    this.root = gltf.scene;
    this.root.position.set(0, 0, z);
    this.root.rotation.y = fwdZ > 0 ? 0 : Math.PI;
    this.bones = {};
    this.meshes = [];
    this.parts = {};
    this.root.traverse((o) => {
      if (o.isBone) this.bones[o.name.replace(/^Bip01_?/, '')] = o;
      if (o.isSkinnedMesh) {
        o.frustumCulled = false;
        o.castShadow = o.receiveShadow = true;
        this.meshes.push(o);
        this.parts[o.material.name] = o;
      }
    });
    this.root.updateMatrixWorld(true);
    this.pelvis = this.bone('Pelvis');
    this.spine = ['Spine', 'Spine1', 'Spine2'].map((n) => this.bone(n));
    this.neck = this.bone('Neck');
    this.head = this.bone('Head');
    this.eyes = [this.bone('REye'), this.bone('LEye')];
    this.faceFwd = (o) => this.fwd.clone().applyQuaternion(worldQuat(o, Q()).invert());
    this.headFwd = this.faceFwd(this.head);
    this.eyeFwd = this.eyes.map(this.faceFwd);
    this.lids = [['REyeBlinkTop', 0, 1], ['LEyeBlinkTop', 1, 1], ['REyeBlinkBottom', 0, -0.3], ['LEyeBlinkBottom', 1, -0.3]]
      .map(([n, eye, k]) => {
        const b = this.bone(n);
        return { b, eye: this.eyes[eye], k, p: b.position.clone(), q: b.quaternion.clone() };
      });
    this.brows = ['LInnerEyebrow', 'RInnerEyebrow', 'MMiddleEyebrow'].map((n) => this.bone(n));
    this.jaw = this.bone('MJaw');
    this.ease = face?.lid || 0;
    this.expression = face ? this.compose(face) : [];
    this.faceBase = [...this.lids.map((l) => [l.b, l.b.quaternion.clone()]), ...this.eyes.map((e) => [e, e.quaternion.clone()])];
    this.thighs = [this.bone('L_Thigh'), this.bone('R_Thigh')];
    this.mouth = [this.bone('LMouthCorner'), this.bone('RMouthCorner')];
    this.lips = [this.bone('MUpperLip'), this.bone('MBottomLip')];
    this.rigs = { R: new HandRig(this, 'R'), L: new HandRig(this, 'L') };

    this.mixer = new THREE.AnimationMixer(this.root);
    this.actions = {};
    for (const clip of gltf.animations) this.actions[clip.name] = this.mixer.clipAction(clip);
    this.baseName = hand === 'L' ? 'idle' : 'breathe';
    this.base = this.actions[this.baseName] || Object.values(this.actions)[0];
    this.base.play();
    this.base.time = fwdZ > 0 ? 0 : 3.3;
    this.gesture = null;

    // bones we overwrite after the mixer; restored before it runs again
    this.touched = [this.pelvis, ...this.spine, this.neck, this.head,
      ...['R', 'L'].flatMap((S) => [this.rigs[S].upper.parent, this.rigs[S].upper, this.rigs[S].fore, this.rigs[S].hand]),
      ...this.thighs, ...this.brows, this.jaw, ...this.mouth, ...this.lips];
    this.saved = this.touched.map((b) => ({ b, p: b.position.clone(), q: b.quaternion.clone() }));
    this.active = hand;
    this.mover = new Hand(this, hand, restZ);
    this.other = new Hand(this, hand === 'R' ? 'L' : 'R', restZ);
    this.hands = { [this.mover.S]: this.mover, [this.other.S]: this.other };
    this.mood = { lean: 0, head: 0 };
    this.leanNow = 0;
    // how much the back takes a far reach, and how much the arm may lengthen instead
    this.bend = 1;
    this.maxStretch = MAX_STRETCH;
    this.wide = false; // hands beside the board rather than in front of the body
    this.moodNow = 0;
    this.headDrop = 0;
    this.lookAt = V().set(0, 0.8, 0);
    this.lookNow = V().copy(this.lookAt);
    this.blinkIn = 1 + Math.random() * 3;
    this.blinkT = 1;
    this.faceHeadY = 0;
    // play-fighting: how far out of the chair (0..1), a lean asked for by the other's swing, and the hit
    this.lunge = 0; // how far the back is tipped into it, 0..1
    this.brace = 0;
    this.hurt = null; // { t } seconds since a slap landed
    this.sore = null; // { t, kind, was, hold, rubbed } the cheek for the seconds after: mark, face, rub
    this.squint = 0; // lids narrowed (+) or wide (-)
    this.leanIn = 0; // the head tipped into a rubbing hand, 0..1
    this.annoy = null; // { t, shake } a draw refused
  }

  /** A resting expression on the face bones: lips together, the hint of a smile, soft brows. */
  compose({ lips = 0, smile = 0, brow = 0 }) {
    const moved = [];
    const nudge = (name, up, out = 0) => {
      const b = this.bone(name);
      b.parent.updateWorldMatrix(true, false);
      const at = worldPos(b, V()).addScaledVector(this.right, out);
      at.y += up;
      moved.push([b, b.parent.worldToLocal(at)]);
    };
    nudge('MBottomLip', lips);
    nudge('MUpperLip', -lips * 0.25);
    for (const [S, out] of [['R', 1], ['L', -1]]) {
      nudge(`${S}MouthBottom`, lips * 0.7);
      nudge(`${S}MouthCorner`, smile + lips * 0.3, out * smile * 0.7);
      nudge(`${S}Cheek`, smile * 0.5);
      nudge(`${S}InnerEyebrow`, brow);
    }
    nudge('MMiddleEyebrow', brow);
    return moved;
  }

  /** The whole back tips forward from the hips; seat, legs and feet stay where they are. */
  tip(angle) {
    const hips = () => worldPos(this.thighs[0], V()).add(worldPos(this.thighs[1], V())).multiplyScalar(0.5);
    const at = hips(), legs = this.thighs.map((t) => worldQuat(t, Q()));
    turnWorld(this.pelvis, _q.setFromAxisAngle(this.leanAxis, angle));
    const parent = this.pelvis.parent;
    this.pelvis.position.copy(parent.worldToLocal(worldPos(this.pelvis, V()).add(at.sub(hips()))));
    this.thighs.forEach((t, i) => setWorldQuat(t, legs[i]));
  }

  /** The head whips away from the hand, springs back, and then comes the look. */
  flinch(dt) {
    const h = this.hurt, t = (h.t += dt), late = Math.max(0, t - 0.22);
    const e = t < 0.09 ? smooth(0, 0.09, t) : Math.exp(-7 * late) * Math.cos(9 * late);
    // the slap comes from the clock side (+x) for both, so away from it is toward -x
    const away = -this.fwd.z;
    turnWorld(this.head, _q.setFromAxisAngle(UP, away * rad(32) * e));
    // no rock while the hand has a piece: a grip stays exact
    if (!this.reducedMotion && !this.mover.busy) turnWorld(this.spine[1], _q.setFromAxisAngle(this.fwd, this.fwd.z * rad(5) * e));
    if (t > 1.9) this.hurt = null;
  }

  /** A blow to the cheek: the mark comes up over whatever was still showing; a fist wipes out the finger print. */
  sting(kind) {
    const was = this.marks();
    if (kind === 'punch') was.slap = 0;
    this.sore = { t: 0, kind, was, hold: STING[kind], rubbed: false };
  }

  /** How strongly each mark shows now, 0..1. */
  marks() {
    const s = this.sore;
    if (!s) return { slap: 0, punch: 0 };
    const left = 1 - smooth(s.hold, s.hold + STING.fade, s.t), up = smooth(0.08, 0.28, s.t);
    const of = (k) => left * (k === s.kind ? s.was[k] + (1 - s.was[k]) * up : s.was[k]);
    return { slap: of('slap'), punch: of('punch') };
  }

  /** Surprise first, then cross and put out until the hit wears off. */
  ache(dt) {
    const s = this.sore, t = (s.t += dt);
    const surprise = smooth(0.02, 0.1, t) * (1 - smooth(0.35, 0.6, t));
    const cross = smooth(0.4, 0.7, t) * (1 - smooth(s.hold, s.hold + STING.fade, t));
    if (surprise > 0) {
      this.frown(-0.006 * surprise);
      turnWorld(this.jaw, _q.setFromAxisAngle(this.right, -rad(11) * surprise));
    }
    this.scowl(cross);
    this.squint += cross - surprise;
    if (t > s.hold + STING.fade) this.sore = null;
  }

  /** Brows down and drawn together, lips pressed, corners of the mouth down. */
  scowl(k) {
    if (k <= 0) return;
    this.brows.forEach((b, i) => this.shift(b, -0.0065 * k, [0.003, -0.003, 0][i] * k));
    this.mouth.forEach((b, i) => this.shift(b, -0.0022 * k, (i ? 0.0014 : -0.0014) * k));
    this.shift(this.lips[0], -0.001 * k);
    this.shift(this.lips[1], 0.0016 * k);
  }

  /** Move a face bone by metres: up, and toward the person's right. */
  shift(b, up, side = 0) {
    b.parent.updateWorldMatrix(true, false);
    const at = worldPos(b, V()).addScaledVector(this.right, side);
    at.y += up;
    b.position.copy(b.parent.worldToLocal(at));
  }

  /** The head leans a little into the hand that rubs it. */
  tipHead(dt) {
    if (!this.mover.queue[0]?.rub) this.leanIn = THREE.MathUtils.damp(this.leanIn, 0, 7, dt);
    if (this.leanIn > 0.001) turnWorld(this.head, _q.setFromAxisAngle(this.fwd, -this.fwd.z * rad(7) * this.leanIn));
  }

  frown(by) {
    for (const b of this.brows) this.shift(b, -by);
  }

  /**
   * Refusing a draw: brows down for two seconds, and either the mouth around the sound as the hand is
   * struck (a woman's short "Non!", a man's grunt), lips shut after it, or only a shake of the head.
   */
  refuse(dt) {
    const a = this.annoy, t = (a.t += dt), she = this.entry.voice === 'f';
    const cross = 0.85 * smooth(0, 0.1, t) * (1 - smooth(1.6, 2, t)); // put out, not as after a slap
    this.brows.forEach((b, i) => this.shift(b, -0.0075 * cross, [0.0035, -0.0035, 0][i] * cross));
    this.squint += cross;
    const shut = smooth(0.3, 0.45, t) * cross; // the lips press once the sound is out
    this.shift(this.lips[0], -0.001 * shut);
    this.shift(this.lips[1], 0.0016 * shut);
    this.mouth.forEach((b) => this.shift(b, -0.0022 * shut));
    if (a.shake) {
      turnWorld(this.neck, _q.setFromAxisAngle(UP, rad(12) * Math.sin(t * 11) * smooth(0, 0.15, t) * (1 - smooth(0.7, 1.1, t))));
    } else {
      const open = Math.sin(Math.PI * clamp(t / (she ? 0.24 : 0.3), 0, 1));
      turnWorld(this.jaw, _q.setFromAxisAngle(this.right, -rad(she ? 9 : 7) * open));
      const round = she ? smooth(0.06, 0.14, t) * (1 - smooth(0.24, 0.34, t)) : 0; // the "o" of it
      if (round > 0) this.mouth.forEach((b, i) => {
        const w = worldPos(b, V()).addScaledVector(this.right, (i ? -0.0035 : 0.0035) * round);
        b.parent.updateWorldMatrix(true, false);
        b.position.copy(b.parent.worldToLocal(w));
      });
    }
    if (t > 2) this.annoy = null;
  }

  bone(n) {
    const b = this.bones[n] || this.bones[n.replace(/ /g, '_')];
    if (!b) throw new Error(`avatar bone missing: ${n}`);
    return b;
  }

  /** Rest the hands wide on the table, leaning on them, or close to the body. */
  sprawl(wide) {
    if (wide === this.wide) return;
    this.wide = wide;
    for (const hand of Object.values(this.hands)) {
      const rest = wide ? hand.restWide : hand.restNear;
      hand.restWrist.copy(rest.wrist);
      hand.restQuat.copy(rest.quat);
    }
  }

  play(name, fade = 0.5) {
    const a = this.actions[name];
    if (!a || a === this.base || this.gesture === a || this.reducedMotion) return;
    if (this.gesture) this.gesture.fadeOut(fade);
    this.gesture = a;
    a.reset().setLoop(THREE.LoopOnce).fadeIn(fade).play();
    this.base.fadeOut(fade);
  }

  endGesture(fade = 0.45) {
    if (!this.gesture) return;
    this.gesture.fadeOut(fade);
    this.base.reset().fadeIn(fade).play();
    this.gesture = null;
  }

  /** Spine lean and twist for reach amount s in [0,1] plus the emotional lean. */
  applyLean(s, mood, twistSign) {
    for (const k of this.spine) k.quaternion.copy(this.saved.find((x) => x.b === k).q);
    this.pelvis.position.copy(this.saved[0].p);
    const bend = this.bend + (1 - this.bend) * this.lunge;
    const lean = rad(clamp(s * 38 * bend + mood, -10, 45)) / 3;
    const twist = (rad(16) * s * bend * twistSign) / 3;
    for (const b of this.spine) {
      b.updateWorldMatrix(true, false);
      turnWorld(b, _q.setFromAxisAngle(this.leanAxis, lean));
      turnWorld(b, _q.setFromAxisAngle(UP, twist));
    }
    if (s > 0) {
      const slide = _c.copy(this.fwd).multiplyScalar(0.07 * s * bend);
      const parent = this.pelvis.parent;
      parent.updateWorldMatrix(true, false);
      const at = worldPos(this.pelvis, _d).add(slide);
      this.pelvis.position.copy(parent.worldToLocal(at));
    }
  }

  /** Smallest lean that brings the wrist target within `share` of the arm's length. */
  reach(hand, share = 0.96) {
    const rig = this.rigs[hand.S];
    const sign = hand.S === 'R' ? 1 : -1;
    const limit = (rig.a + rig.b) * share;
    const dist = (s) => {
      this.applyLean(s, this.moodNow, sign);
      return worldPos(rig.upper, _e).distanceTo(hand.wrist);
    };
    if (dist(0) <= limit) return 0;
    let lo = 0, hi = 1;
    if (dist(1) <= limit) {
      for (let i = 0; i < 6; i++) {
        const mid = (lo + hi) / 2;
        if (dist(mid) <= limit) hi = mid; else lo = mid;
      }
    }
    return hi;
  }

  /** Point the arm at the hand's wrist target, then give the hand its rotation. */
  solve(hand, weightClip) {
    const rig = this.rigs[hand.S];
    // swinging, the shoulder comes round and forward with the arm, so the arm itself need not grow
    if (hand.queue[0]?.strike && this.lunge > 0.001 && !this.own) {
      const collar = rig.upper.parent, at = worldPos(collar, V()), now = worldPos(rig.upper, V()).sub(at).normalize();
      const to = V().copy(hand.wrist).sub(at).normalize();
      const turn = Q().setFromUnitVectors(now, to), angle = 2 * Math.acos(Math.min(1, Math.abs(turn.w)));
      // a shoulder only comes so far: more drags a jacket out like a wing, and the back supplies the rest
      turnWorld(collar, new THREE.Quaternion().slerp(turn, Math.min(1, rad(17) / Math.max(angle, 1e-4)) * Math.min(1, this.lunge)));
    }
    if (hand.behind > 0.001) { // your own shoulder stays out of your picture: out, back and down
      const at = worldPos(rig.upper, V()).addScaledVector(this.right, (hand.S === 'R' ? 0.09 : -0.09) * hand.behind)
        .addScaledVector(this.fwd, -0.1 * hand.behind).addScaledVector(UP, -0.05 * hand.behind);
      rig.upper.position.copy(rig.upper.parent.worldToLocal(at));
      rig.upper.updateWorldMatrix(false, true);
    }
    const S = worldPos(rig.upper, V());
    (hand.shoulder ??= V()).copy(S); // mid-frame the body is unposed: aim by where this was last posed
    const clipElbow = worldPos(rig.fore, V()).sub(S);
    const clipWrist = worldPos(rig.hand, V());
    const clipQuat = worldQuat(rig.hand, Q());
    const out = hand.S === 'R' ? 1 : -1;
    const target = V().copy(hand.wrist);
    const want = Q().copy(hand.quat);
    if (weightClip > 0) {
      target.lerp(clipWrist, weightClip);
      want.slerp(clipQuat, weightClip);
    }
    // a far square may need a little more arm than the model has
    // a swing never grows the arm (it leans further instead); a handshake a finger at most
    const cap = hand.queue[0]?.strike ? 1 : hand.queue[0]?.shake ? 1.08 : this.maxStretch;
    const stretch = clamp(S.distanceTo(target) / ((rig.a + rig.b) * 0.985), 1, cap);
    rig.fore.position.copy(rig.restFore).multiplyScalar(stretch);
    rig.hand.position.copy(rig.restHand).multiplyScalar(stretch);
    // the elbow hangs low and outside; it swings only as far as it must to keep the forearm in line with the hand
    const reaching = smooth(0, 0.2, hand.wrist.distanceTo(hand.restWrist));
    const knuckles = _a.copy(rig.fLocal).applyQuaternion(want);
    const yaw = Math.atan2(knuckles.x, knuckles.z);
    const pole = V();
    const at = (swing) => {
      // reaching, the elbow comes up a little so the wrist stays raised over the man
      // leant in to meet a slap, the elbows go out rather than down into the table
      const braced = this.brace || this.hurt ? this.lunge : 0; // only the one being struck
      pole.copy(this.right).multiplyScalar(out * (swing + 0.8 * braced)).addScaledVector(this.fwd, -0.3).setY(-1 + 0.6 * reaching + 0.75 * braced);
      if (weightClip > 0) pole.lerp(clipElbow.clone().normalize(), weightClip);
      const sol = solveArm(S.toArray(), target.toArray(), rig.a * stretch, rig.b * stretch, pole.toArray());
      const d = Math.atan2(sol.wrist[0] - sol.elbow[0], sol.wrist[2] - sol.elbow[2]) - yaw;
      sol.off = Math.atan2(Math.sin(d), Math.cos(d));
      return sol;
    };
    let sol = at(0.4);
    if (hand.queue[0]?.strike) { // a swinging arm: elbow low and only a little outside, so the forearm rises into the blow
      pole.copy(V().fromArray(sol.elbow).sub(S)).normalize().lerp(V().copy(this.right).multiplyScalar(out * 0.55).addScaledVector(this.fwd, -0.15).setY(-1).normalize(), smooth(0.02, 0.18, hand.wrist.distanceTo(hand.restWrist)));
      sol = solveArm(S.toArray(), target.toArray(), rig.a * stretch, rig.b * stretch, pole.toArray());
    } else if (Math.abs(sol.off) > rad(6) && weightClip < 0.5) {
      // swinging the elbow out turns the forearm inward
      const limit = Math.sign(sol.off) * rad(6);
      let lo = 0.4, hi = (sol.off > 0) === (out > 0) ? -0.5 : 1.8;
      if (at(hi).off * Math.sign(limit) > Math.abs(limit)) lo = hi;
      else {
        for (let i = 0; i < 9; i++) {
          const mid = (lo + hi) / 2;
          if (at(mid).off * Math.sign(limit) > Math.abs(limit)) lo = mid; else hi = mid;
        }
      }
      sol = at(lo === hi ? lo : hi);
    }
    if (hand.queue[0]?.shake) { // thumb up, the elbow stays out over the table edge, clear of your own men
      pole.copy(V().fromArray(sol.elbow).sub(S)).normalize().lerp(V().copy(this.right).multiplyScalar(out).addScaledVector(this.fwd, -0.2).setY(0.08).normalize(), smooth(0.12, 0.42, hand.wrist.distanceTo(hand.restWrist))); // not until the hand is well out, or it flaps
      sol = solveArm(S.toArray(), target.toArray(), rig.a * stretch, rig.b * stretch, pole.toArray());
    }
    if (hand.tuck > 0.001) { // a hand to its own cheek: the elbow hangs low, a little forward
      pole.copy(V().fromArray(sol.elbow).sub(S)).normalize().lerp(V().copy(this.right).multiplyScalar(out * 0.45).addScaledVector(this.fwd, 0.25).setY(-1).normalize(), hand.tuck);
      sol = solveArm(S.toArray(), target.toArray(), rig.a * stretch, rig.b * stretch, pole.toArray());
    }
    const elbow = V().fromArray(sol.elbow), wrist = V().fromArray(sol.wrist);
    aim(rig.upper, rig.fore, elbow);
    aim(rig.fore, rig.hand, wrist);
    if (hand.queue[0]?.strike && hand.align > 0) { // the hand keeps the line the swing asks for, as far as a wrist bends
      const asked = want.clone(), along = V().copy(wrist).sub(elbow).normalize();
      const knuckle = rig.fLocal.clone().applyQuaternion(want), over = knuckle.angleTo(along) - rad(30);
      if (over > 0) want.premultiply(new THREE.Quaternion().slerp(Q().setFromUnitVectors(knuckle, along), (over / (over + rad(30))) * hand.align));
      (hand.gave ??= Q()).copy(want).multiply(asked.invert()); // what the wrist gave up, for the next frame's aim
    }
    // share the wrist roll with the forearm so the skin does not twist like a wrapper
    const axis = worldPos(rig.hand, V()).sub(worldPos(rig.fore, V())).normalize();
    const natural = worldQuat(rig.fore, Q()).multiply(hand.restHandQ);
    const delta = want.clone().multiply(natural.invert());
    if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
    const proj = delta.x * axis.x + delta.y * axis.y + delta.z * axis.z;
    const twist = Q().set(axis.x * proj, axis.y * proj, axis.z * proj, delta.w).normalize();
    turnWorld(rig.fore, Q().slerp(twist, 0.6));
    setWorldQuat(rig.hand, want);
  }

  update(dt, now) {
    for (const s of this.saved) { s.b.position.copy(s.p); s.b.quaternion.copy(s.q); }
    for (const [b, q] of this.faceBase) b.quaternion.copy(q);
    for (const l of this.lids) { l.b.position.copy(l.p); }
    if (this.gesture && this.gesture.time >= this.gesture.getClip().duration - 0.5) this.endGesture();
    this.mixer.update(this.reducedMotion ? 0 : dt);
    // the clips carry the face bones at rest, so the expression is laid on after them
    for (const [b, p] of this.expression) b.position.copy(p);
    for (const s of this.saved) { s.p.copy(s.b.position); s.q.copy(s.b.quaternion); }
    this.root.updateMatrixWorld(true);

    this.mover.update(dt);
    this.other.update(dt);

    // gesture clips own an arm only while it is raised off the table and idle
    const clipWeight = {};
    for (const S of ['R', 'L']) {
      const hand = this.hands[S];
      const y = worldPos(this.rigs[S].hand, _a).y;
      clipWeight[S] = this.gesture && !hand.busy ? smooth(0.86, 0.99, y) : 0;
    }
    const swung = this.mover.queue[0]?.strike; // a swing brings its own lean: the mood's on top would bow the head into the pieces
    this.moodNow = THREE.MathUtils.damp(this.moodNow, (swung ? 0 : this.mood.lean) + (this.wide ? 2 : 0), swung ? 14 : 3, dt);
    const swing = this.mover.queue[0];
    // a swing that was cut short takes its propping hand back with it
    if (!swing?.strike && this.other.queue[0]?.prop) this.other.queue.length = 0;
    const lead = this.other.busy && !swing?.strike ? this.other : this.mover;
    const sign = lead.S === 'R' ? 1 : -1;
    const want = swing?.strike ? swing.lunge : swing?.shake ? swing.lean ?? 0 : this.brace;
    // a hand that has just picked a piece up wants its back at once
    this.lunge = THREE.MathUtils.damp(this.lunge, want, want > this.lunge ? 22 : this.mover.follow ? 40 : 11, dt);
    // a strike leans until the elbow can stay bent (never past 0.8 of the deepest reach); a move by its need
    let s = swing?.strike ? this.lunge * clamp(this.reach(lead, 0.88), 0.25, 0.8) : Math.max(this.reach(lead), 0.25 * this.lunge);
    // follow the need quickly but never snap; the arm gives a little while the back catches up
    // straight out of a slap (given or taken) the back gets out of the grip's way quicker
    const hurry = this.mover.follow && (this.brace || this.hurt || this.lunge > 0.001) && s < this.leanNow;
    const eased = THREE.MathUtils.damp(this.leanNow, s, hurry ? 40 : swing?.strike ? 30 : 14, dt);
    this.applyLean(eased, this.moodNow, sign);
    const rig = this.rigs[lead.S];
    if (swing?.strike || worldPos(rig.upper, _a).distanceTo(lead.wrist) <= (rig.a + rig.b) * this.maxStretch * 0.97) s = eased;
    else this.applyLean(s, this.moodNow, sign);
    this.leanNow = s;
    // nearly all the reach comes from the hips: the seat stays on the chair
    const hips = rad(22) * this.lunge;
    if (this.lunge > 0.001) this.tip(hips);
    // a deep lean would put the neckline among the back-rank men: rise off the seat instead of bowing lower
    if (this.lunge > 0.001 && !swing?.shake) {
      const up = worldPos(this.pelvis, V());
      up.y += 0.055 * Math.min(1, this.lunge);
      this.pelvis.position.copy(this.pelvis.parent.worldToLocal(up));
    }
    // keep the head level while the back bends
    const bend = this.bend + (1 - this.bend) * this.lunge;
    const counter = -rad(clamp(s * 38 * bend + this.moodNow, -10, 45)) * 0.6 - hips * 0.7;
    this.neck.updateWorldMatrix(true, false);
    turnWorld(this.neck, _q.setFromAxisAngle(this.leanAxis, counter));
    const warm = this.greet ? this.greeting(dt) : 0;
    this.gaze(dt);
    this.squint = 0;
    if (this.hurt) this.flinch(dt);
    if (this.sore) this.ache(dt);
    if (this.annoy) this.refuse(dt);
    this.tipHead(dt);
    for (const S of ['R', 'L']) {
      if (clipWeight[S] < 0.999) {
        this.solve(this.hands[S], clipWeight[S]);
        this.rigs[S].apply(this.hands[S].pose);
        if (!this.hands[S].busy && !this.reducedMotion) this.fidget(S, now);
      }
    }
    this.blink(dt, warm);
  }

  /** Across the handshake: eyes to the hands then the face, a short nod, a small easy smile. */
  greeting(dt) {
    const g = this.greet;
    g.t += dt;
    if (g.t > 3) { this.greet = null; return 0; }
    if (g.t < 0.7) this.lookAt.copy(SHAKE_AT);
    else g.face(this.lookAt);
    const warm = smooth(0.35, 0.9, g.t) * (1 - smooth(2.2, 2.9, g.t));
    const nod = Math.sin(Math.PI * clamp((g.t - 0.95) / 0.55, 0, 1));
    turnWorld(this.neck, _q.setFromAxisAngle(this.leanAxis, rad(7) * nod));
    this.mouth.forEach((b, i) => {
      const out = this.right.clone().multiplyScalar(i ? 0.0022 : -0.0022);
      const at = worldPos(b, V()).addScaledVector(UP, 0.0035 * warm).addScaledVector(out, warm);
      b.parent.updateWorldMatrix(true, false);
      b.position.copy(b.parent.worldToLocal(at));
    });
    return warm;
  }

  /** A resting finger stirs now and then. */
  fidget(S, now) {
    const rig = this.rigs[S], i = S === 'R' ? 3 : 9;
    const stir = Math.max(0, Math.sin((now || 0) * 0.00083 + (S === 'R' ? 0 : 2.4) + (this.fwd.z > 0 ? 1.1 : 0))) ** 24;
    rig.fingers[i].quaternion.multiply(_q.setFromAxisAngle(rig.flex[i], -rad(7) * stir));
  }

  gaze(dt) {
    this.lookNow.lerp(this.lookAt, 1 - Math.exp(-9 * dt));
    this.headDrop = THREE.MathUtils.damp(this.headDrop, this.mood.head, 2.5, dt);
    const limit = (cur, want, max) => {
      const angle = cur.angleTo(want);
      if (angle <= max) return want;
      const target = want.clone();
      return want.copy(cur).lerp(target, max / angle).normalize();
    };
    const cur = this.headFwd.clone().applyQuaternion(worldQuat(this.head, _q));
    const want = this.lookNow.clone().sub(worldPos(this.head, _b)).addScaledVector(UP, -0.02).normalize();
    want.y = Math.max(want.y, -0.45); // chin only so far down, or the face is lost; the eyes do the rest
    want.normalize();
    const dq = Q().setFromUnitVectors(cur, limit(cur, want, rad(32)));
    this.neck.updateWorldMatrix(true, false);
    turnWorld(this.neck, Q().slerp(dq, 0.35));
    turnWorld(this.head, Q().slerp(dq, 0.45));
    if (this.headDrop > 0.001) turnWorld(this.head, _q.setFromAxisAngle(this.leanAxis, this.headDrop));
    for (let i = 0; i < 2; i++) {
      const eye = this.eyes[i];
      const c = this.eyeFwd[i].clone().applyQuaternion(worldQuat(eye, _q));
      const w = this.lookNow.clone().sub(worldPos(eye, _b));
      if (this.dart) w.add(this.dart);
      w.normalize();
      turnWorld(eye, Q().setFromUnitVectors(c, limit(c, w, rad(24))));
    }
  }

  blink(dt, soft = 0) {
    this.blinkIn -= dt;
    if (this.blinkIn <= 0) {
      this.blinkIn = 2.5 + Math.random() * 3.5;
      this.blinkT = 0;
    }
    this.blinkT += dt / 0.16;
    const shut = this.hurt && this.hurt.t < 0.12 ? 1 : 0;
    const closed = Math.max(shut, this.blinkT < 1 ? Math.sin(this.blinkT * Math.PI) : 0);
    // the upper lid follows the eye down; without this a look at the board reads as a stare
    const down = Math.max(0, -_a.copy(this.lookNow).sub(worldPos(this.head, _b)).normalize().y);
    // only a little: seen from across the table, a lid that drops far turns the eyes into dark slits
    // smiling, the lids come down a shade: an open stare reads as alarm
    const squint = this.squint * (this.squint > 0 ? 0.17 : 0.14);
    const angle = clamp(closed * 0.52 + 0.04 + this.ease + soft * 0.3 + down * 0.11 + Math.max(0, this.headDrop) * 0.15 + squint, -0.1, 0.55);
    if (Math.abs(angle) < 0.001) return;
    for (const l of this.lids) {
      // swing the lid about the eyeball centre
      const parent = l.b.parent;
      parent.updateWorldMatrix(true, false);
      const centre = parent.worldToLocal(worldPos(l.eye, V()));
      const axisW = this.right;
      const axis = axisW.clone().applyQuaternion(worldQuat(parent, _q).invert());
      const q = Q().setFromAxisAngle(axis, -angle * l.k);
      l.b.position.sub(centre).applyQuaternion(q).add(centre);
      l.b.quaternion.premultiply(q);
    }
  }
}

// ---------------------------------------------------------------- one hand's timeline

class Hand {
  constructor(person, S, restZ) {
    this.person = person;
    this.S = S;
    this.rig = person.rigs[S];
    const out = (S === 'R' ? 1 : -1);
    const side = person.right.clone().multiplyScalar(out);
    // forearms forward about shoulder width apart, toed in a little, the two not quite alike
    const fingers = person.fwd.clone().addScaledVector(side, S === 'R' ? -0.15 : -0.2).normalize();
    fingers.y = 0.04;
    fingers.normalize();
    const palm = new THREE.Vector3(0, -1, 0).addScaledVector(side, -0.06).normalize();
    this.restQuat = this.rig.orient(this.rig.fLocal, this.rig.nLocal, fingers, palm, Q());
    this.restWrist = side.clone().multiplyScalar(S === 'R' ? 0.165 : 0.172);
    this.restWrist.y = this.settle(this.restQuat);
    this.restWrist.z = restZ;
    // the hand's rotation relative to the forearm at bind, for sharing wrist roll
    this.restHandQ = this.rig.hand.quaternion.clone();
    this.wrist = this.restWrist.clone();
    this.quat = this.restQuat.clone();
    this.pose = this.rig.rest.map((q) => q.clone());
    this.restNear = { wrist: this.restWrist.clone(), quat: this.restQuat.clone() };
    // the opponent you look at keeps the same hands, moved out beside the board
    const wide = person.spread || { x: 0.33, z: 0.43 }; // narrower shoulders rest the hands closer in
    this.restWide = {
      wrist: side.clone().multiplyScalar(wide.x).setY(this.restWrist.y).setZ(-person.fwd.z * wide.z),
      quat: this.restQuat.clone(),
    };
    this.queue = [];
    this.follow = null;
    this.hover = null; // own man under a resting mouse pointer
    this.tuck = 0; // how far the elbow has swung in for a hand on the face
    this.behind = 0; // your own shoulder drawn back, out of your picture
  }

  get busy() { return this.queue.length > 0 || this.follow !== null; }

  /** Curl each resting finger until its tip meets the wood; returns the wrist height that goes with it. */
  settle(quat) {
    const rig = this.rig, lift = 0.04;
    const origin = worldPos(rig.hand, V()), turn = quat.clone().multiply(worldQuat(rig.hand, Q()).invert());
    const rest = rig.rest, straight = rig.curl(new Array(12).fill(0), [4, 8, 10]);
    for (const f of [1, 2, 3, 4]) {
      const bent = [0, 1, 2].map((j) => rest[f * 3 + j].clone());
      let lo = 0, hi = 3.5;
      for (let i = 0; i < 10; i++) {
        const k = (lo + hi) / 2;
        for (let j = 0; j < 3; j++) rest[f * 3 + j].slerpQuaternions(straight[f * 3 + j], bent[j], k);
        rig.apply(rest);
        const low = Math.min(...rig.padWorld(f, []).map((p) => p.sub(origin).applyQuaternion(turn).y));
        if (lift + low > 0.002) lo = k; else hi = k;
      }
    }
    // the thumb: down beside the first finger, on the wood rather than through it
    const mean = (f) => rig.padWorld(f, []).reduce((a, p) => a.add(p), V()).divideScalar(rig.pads[f].length).sub(origin).applyQuaternion(turn);
    rig.apply(rest);
    const index = mean(1), base = rest[0].clone();
    const swing = (a, b) => rest[0].copy(base).multiply(_q.setFromAxisAngle(rig.thumbAxes[1], rad(a))).multiply(_r.setFromAxisAngle(rig.thumbAxes[2], rad(b)));
    let best = Infinity, pick;
    for (let a = -60; a <= 60; a += 6) {
      for (let b = -48; b <= 48; b += 6) {
        swing(a, b);
        rig.apply(rest);
        const low = Math.min(...rig.padWorld(0, []).map((p) => p.sub(origin).applyQuaternion(turn).y));
        const cost = 9 * (lift + low - 0.003) ** 2 + (mean(0).distanceTo(index) - 0.05) ** 2 + 1e-7 * (a * a + b * b);
        if (cost < best) { best = cost; pick = [a, b]; }
      }
    }
    swing(...pick);
    rig.apply(rest);
    return TABLE + lift;
  }

  push(seg) { this.queue.push(seg); }

  /** Drop whatever is queued. Contacts still sound (`cue`), a slap that never landed (`hit`) does not. */
  abort() {
    for (const seg of this.queue.splice(0)) seg.cue?.();
  }

  update(dt) {
    this.tuck = THREE.MathUtils.damp(this.tuck, this.queue[0]?.rub ? 1 : 0, 6, dt);
    const gesture = this.queue[0]?.strike || this.queue[0]?.shake || this.queue[0]?.rub;
    this.behind = THREE.MathUtils.damp(this.behind, this.person.own && gesture ? 1 : 0, gesture ? 14 : 3, dt);
    if (this.follow) return this.follow(dt, this);
    let ms = dt * 1000;
    while (this.queue.length) {
      const s = this.queue[0];
      if (s.t === undefined) {
        s.t = 0;
        s.from = { wrist: this.wrist.clone(), quat: this.quat.clone(), pose: this.pose.map((q) => q.clone()) };
        s.begin?.(this);
      }
      const used = Math.min(ms, s.dur - s.t);
      s.t += used;
      ms -= used;
      const u = s.dur > 0 ? Math.min(1, s.t / s.dur) : 1;
      s.piece?.(u);
      s.hand?.(u, this, s.from);
      if (u < 1) return;
      this.queue.shift();
      s.cue?.();
      s.hit?.();
    }
    // nothing left to do: wait above a hovered man, or settle back onto the table
    const man = this.hover;
    const goal = man ? this.grip(above(man, man.pos, 0.035), man.gripR, OPEN) : this.home();
    const k = 1 - Math.exp(-(man ? 22 : 6) * dt);
    this.wrist.lerp(goal.wrist, k);
    this.quat.slerp(goal.quat, k);
    for (let i = 0; i < 15; i++) this.pose[i].slerp(goal.pose[i], k);
  }

  /** Move from the captured start toward goal(u) = {wrist, quat, pose, arc}. */
  toward(u, from, goal) {
    const e = minJerk(u);
    this.wrist.lerpVectors(from.wrist, goal.wrist, e);
    if (goal.arc) this.wrist.y += goal.arc * Math.sin(Math.PI * e);
    this.quat.slerpQuaternions(from.quat, goal.quat, smooth(0, 1, Math.min(1, u * 1.3)));
    for (let i = 0; i < 15; i++) this.pose[i].slerpQuaternions(from.pose[i], goal.pose[i], e);
  }

  /** Wrist and rotation that put the pinch at `point` (a world position on a piece). */
  grip(point, radius, open = 0) {
    const rig = this.rig;
    const pinch = rig.pinch(radius);
    const pose = open ? rig.pinch(radius + open).pose : pinch.pose;
    const socket = pinch.socket;
    const out = this.S === 'R' ? 1 : -1;
    const shoulder = worldPos(rig.upper, V());
    const to = point.clone().sub(shoulder);
    to.y = 0;
    const far = to.length();
    to.normalize();
    // the hand runs on in the direction from the shoulder to the man, never turned across the board
    const fwd = this.person.fwd;
    const yaw = clamp(Math.atan2(fwd.z * to.x - fwd.x * to.z, fwd.dot(to)), -1.1, 1.1);
    const ahead = fwd.clone().applyAxisAngle(UP, yaw);
    // palm down and the hand nearly level, wrist a little raised; the fingers hang down around the man
    const pitch = rad(-15 + 10 * smooth(0.25, 0.7, far));
    const knuckles = ahead.clone().multiplyScalar(Math.cos(pitch));
    knuckles.y = Math.sin(pitch);
    const palm = new THREE.Vector3(0, -1, 0).addScaledVector(this.person.right, -out * 0.12);
    const quat = rig.orient(rig.fLocal, rig.nLocal, knuckles, palm, Q());
    const wrist = point.clone().sub(socket.clone().applyQuaternion(quat));
    return { wrist, quat, pose };
  }

  /** Hand pose that puts the fingertips on `point` from above and behind. */
  tap(point) {
    const rig = this.rig;
    const ahead = point.clone().sub(worldPos(rig.upper, V())).setY(0).normalize(); // in line with the arm
    const down = ahead.clone().multiplyScalar(0.8);
    down.y = -0.6;
    down.normalize();
    const palm = new THREE.Vector3(0, -1, 0).addScaledVector(ahead, -0.5);
    const quat = rig.orient(rig.pressSocket, rig.nLocal, down, palm, Q());
    const wrist = point.clone().sub(rig.pressSocket.clone().applyQuaternion(quat));
    return { wrist, quat, pose: rig.press };
  }

  home() { return { wrist: this.restWrist, quat: this.restQuat, pose: this.rig.rest }; }

  /** Lock the hand to a held man: wrist, rotation and fingers solved from where the man is now. */
  lock(man) {
    const g = this.grip(above(man, man.pos), man.gripR);
    this.wrist.copy(g.wrist);
    this.quat.copy(g.quat);
    for (let i = 0; i < 15; i++) this.pose[i].copy(g.pose[i]);
  }

  /** World point between thumb and finger, as posed on the skeleton. */
  gripPoint(radius, out) {
    this.rig.hand.updateWorldMatrix(true, false);
    return this.rig.hand.localToWorld(out.copy(this.rig.pinch(radius).socket));
  }

  /** World point under the ring finger, where a captured piece is held. */
  palm(out) {
    const rig = this.rig;
    return out.copy(rig.fLocal).multiplyScalar(0.055).addScaledVector(rig.nLocal, 0.028)
      .addScaledVector(rig.lLocal, -0.02).applyQuaternion(this.quat).add(this.wrist);
  }
}

// ---------------------------------------------------------------- choreography

/*
 * A "man" is one physical chess man: { home (world position it belongs on), pos (where it is now),
 * h, gripY, gripR, tilt (Vector3, small lean while carried) }.
 */
const above = (man, at, lift = 0) => new THREE.Vector3(at.x, at.y + man.gripY + lift, at.z);
const OPEN = 0.009;

const approach = (man, ms, lift, arc = 0.04) => ({
  dur: ms,
  hand: (u, h, from) => h.toward(u, from, { ...h.grip(above(man, man.pos, lift), man.gripR, OPEN), arc }),
});
const close = (man, ms) => ({
  dur: ms,
  hand: (u, h, from) => h.toward(u, from, h.grip(above(man, man.pos), man.gripR)),
});
const release = (man, ms, lift) => ({
  dur: ms,
  hand: (u, h, from) => h.toward(u, from, h.grip(above(man, man.pos, lift), man.gripR, OPEN)),
});

/** The man follows an exact path and the hand is solved from it, so it cannot slide or miss. */
function carry(man, ms, from, to, lift) {
  const a = from ? from.clone() : new THREE.Vector3();
  const move = (u) => {
    if (u >= 1) {
      man.pos.copy(to);
      man.tilt.set(0, 0, 0);
      return;
    }
    const along = minJerk(Math.min(1, u / 0.9));
    man.pos.lerpVectors(a, to, along);
    man.pos.y += lift * (1 - Math.abs(2 * Math.min(1, u / 0.97) - 1) ** 2.4);
    const lean = Math.sin(Math.PI * 2 * Math.min(1, u / 0.9)) * 0.05;
    man.tilt.set(to.x - a.x, 0, to.z - a.z).normalize().multiplyScalar(lean);
  };
  return {
    dur: ms,
    begin: () => { if (!from) a.copy(man.pos); },
    piece: move,
    hand: (u, h) => {
      const g = h.grip(above(man, man.pos), man.gripR);
      h.wrist.copy(g.wrist);
      h.quat.copy(g.quat);
      for (let i = 0; i < 15; i++) h.pose[i].copy(g.pose[i]);
    },
  };
}

const travel = (a, b) => 220 + 120 * clamp(a.distanceTo(b) / 0.45, 0, 1);

export const goHome = (hand, ms = 320) => hand.push({
  dur: ms,
  hand: (u, h, from) => h.toward(u, from, { ...h.home(), arc: 0.035 }),
});

/**
 * @param o {man, to, lift, victim, victimSlot, rook:{man,to,lift}, promo:{man, spareAt, slot},
 *   speed, contact(kind, man)}
 */
export function playMove(hand, o) {
  const k = o.speed || 1;
  const { man, to, victim } = o;
  const seg = (s) => hand.push({ ...s, dur: s.dur * k });
  if (victim) {
    seg(approach(victim, 170, 0.045));
    seg(close(victim, 55));
    seg({ dur: 0, cue: () => { victim.held = hand; } });
    seg(approach(man, 160, 0.05, 0.07));
  } else {
    seg(approach(man, 130, 0.045));
  }
  seg(approach(man, 50, 0, 0));
  seg(close(man, 60));
  seg(carry(man, travel(man.home, to), null, to, o.lift));
  seg({ dur: 0, cue: () => o.contact(victim ? 'capture' : 'place', man) });
  seg(release(man, 40, 0.004));
  seg(release(man, 60, 0.05));
  finishMove(hand, o, seg);
  goHome(hand);
}

/** Castling rook, captured man to the tray, promotion swap: all after the move has sounded. */
function finishMove(hand, o, seg) {
  const { man, to, victim } = o;
  if (o.rook) {
    const r = o.rook;
    seg(approach(r.man, 150, 0.05, 0.07));
    seg(approach(r.man, 40, 0, 0));
    seg(close(r.man, 55));
    seg(carry(r.man, travel(r.man.home, r.to), null, r.to, r.lift));
    seg({ dur: 0, cue: () => o.contact('castle', r.man) });
    seg(release(r.man, 90, 0.05));
  }
  if (victim) {
    const slot = o.victimSlot;
    seg({
      dur: 260,
      hand: (u, h, from) => h.toward(u, from, { ...h.grip(above(victim, slot, 0.02), victim.gripR, OPEN), arc: 0.07 }),
    });
    const start = new THREE.Vector3();
    seg({
      dur: 90,
      begin: () => { victim.held = null; start.copy(victim.pos); },
      piece: (u) => {
        victim.held = null;
        victim.pos.lerpVectors(start, slot, minJerk(u));
        victim.tilt.multiplyScalar(1 - u);
      },
      cue: () => { victim.held = null; },
    });
  }
  if (o.promo) {
    const { man: queen, spareAt, slot } = o.promo;
    seg(approach(man, 60, 0, 0));
    seg(close(man, 50));
    seg(carry(man, 260, to, slot, 0.11));
    seg(release(man, 40, 0.01));
    seg({ dur: 0, cue: () => { queen.hidden = false; queen.pos.copy(spareAt); } });
    seg(approach(queen, 180, 0.05, 0.08));
    seg(approach(queen, 40, 0, 0));
    seg(close(queen, 55));
    seg(carry(queen, 300, spareAt, to, 0.11));
    seg({ dur: 0, cue: () => o.contact('place', queen) });
    seg(release(queen, 80, 0.05));
  }
}

/**
 * A person's own move: the man is already in the fingers (or the hand is on its way), so it is
 * set down from where it is and the move sounds within 55 to 175 ms.
 */
export function playQuick(hand, o) {
  const { man, to, victim } = o;
  const seg = (s) => hand.push(s);
  const start = man.pos.clone();
  const flat = Math.hypot(to.x - start.x, to.z - start.z);
  const ms = flat < BOARD.square * 0.75 ? 55 : Math.min(175, 90 + flat * 260);
  const arc = ms > 60 ? (o.lift > 0.05 ? 0.07 : 0.025) : 0;
  const taken = victim && victim.pos.clone();
  const inPalm = new THREE.Vector3();
  seg({
    dur: ms,
    piece: (u) => {
      man.pos.lerpVectors(start, to, minJerk(u));
      man.pos.y += arc * Math.sin(Math.PI * u);
      man.tilt.set(0, 0, 0);
      if (victim) victim.pos.lerpVectors(taken, hand.palm(inPalm), u * u);
    },
    hand: (u, h, from) => h.toward(Math.min(1, (u * ms) / 45), from, h.grip(above(man, man.pos), man.gripR)),
    cue: () => {
      man.pos.copy(to);
      if (victim) victim.held = hand;
      o.contact(victim ? 'capture' : 'place', man);
    },
  });
  if (victim || o.rook || o.promo) {
    seg(release(man, 40, 0.004));
    seg(release(man, 90, 0.055));
    finishMove(hand, o, seg);
    goHome(hand, 220);
  } else { // straight back off the board
    seg(release(man, 20, 0.004));
    goHome(hand, 150);
  }
}

/**
 * A person's own promotion. The pawn is already over the square: the same hand takes it to the
 * edge (with anything it captured), then brings the new piece down with its own sound.
 */
export function playOwnPromotion(hand, o) {
  const { man, to, victim } = o;
  const { man: piece, spareAt, slot } = o.promo;
  const seg = (s) => hand.push(s);
  if (victim) seg({ dur: 0, cue: () => { victim.held = hand; } });
  seg(carry(man, 200, null, slot, 0.09));
  seg(release(man, 40, 0.01));
  if (victim) {
    const start = new THREE.Vector3();
    seg({
      dur: 160,
      hand: (u, h, from) => h.toward(u, from, { ...h.grip(above(victim, o.victimSlot, 0.02), victim.gripR, OPEN), arc: 0.05 }),
    });
    seg({
      dur: 60,
      begin: () => { victim.held = null; start.copy(victim.pos); },
      piece: (u) => { victim.held = null; victim.pos.lerpVectors(start, o.victimSlot, minJerk(u)); },
      cue: () => { victim.held = null; },
    });
  }
  seg({ dur: 0, cue: () => { piece.hidden = false; piece.pos.copy(spareAt); } });
  seg(approach(piece, 150, 0.05, 0.08));
  seg(approach(piece, 40, 0, 0));
  seg(close(piece, 45));
  seg(carry(piece, 240, spareAt, to, 0.11));
  seg({ dur: 0, cue: () => o.contact('place', piece) });
  seg(release(piece, 80, 0.05));
  goHome(hand);
}

/**
 * A hand to the sore cheek: unhurried up, slow strokes for `contact` seconds, relaxed back.
 * `touch()` gives the skin there as it is now, { at, out } in the world.
 */
export function playRub(hand, touch, contact) {
  const rig = hand.rig, person = hand.person;
  const pose = rig.rest.map((q, i) => q.clone().slerp(rig.slap[i], 0.65)); // easy fingers, a little curled
  const goal = (stroke, ring) => {
    const { at, out } = touch();
    const fingers = person.fwd.clone().multiplyScalar(-0.75).add(UP); // up and back, toward the ear
    fingers.addScaledVector(out, -fingers.dot(out)).normalize();
    const quat = rig.orient(rig.fLocal, rig.nLocal, fingers, out.clone().negate(), Q());
    const palm = rig.fLocal.clone().multiplyScalar(0.055).addScaledVector(rig.nLocal, 0.016).applyQuaternion(quat);
    const wrist = at.clone().addScaledVector(out, 0.01).addScaledVector(person.fwd, 0.01).addScaledVector(UP, -0.024) // low, so the fingers stop short of the temple
      .addScaledVector(fingers, stroke)
      .addScaledVector(fingers.clone().cross(out), ring).sub(palm);
    return { wrist, quat, pose };
  };
  const tip = (k) => { person.leanIn = k; };
  hand.push({ rub: true, dur: STING.up * 1000, hand: (u, h, from) => { h.toward(u, from, { ...goal(0, 0), arc: 0.03 }); tip(minJerk(u)); } });
  hand.push({ rub: true, dur: contact * 1000, hand: (u, h) => {
    const phase = Math.PI * 2 * u * contact, ease = smooth(0, 0.12, u) * (1 - smooth(0.88, 1, u)); // a stroke a second
    const g = goal(0.015 * Math.sin(phase) * ease, 0.009 * (1 - Math.cos(phase)) * ease);
    h.wrist.copy(g.wrist);
    h.quat.copy(g.quat);
    for (let i = 0; i < 15; i++) h.pose[i].copy(pose[i]);
    tip(1);
  } });
  hand.push({ rub: true, dur: STING.back * 1000, hand: (u, h, from) => { h.toward(u, from, { ...h.home(), arc: 0.045 }); tip(1 - minJerk(u)); } });
}

/** One tap on the clock button, same hand, no hovering. A person's own press lands in 110 ms. */
export function playPress(hand, button, contact, speed = 1, quick = false) {
  const up = button.clone().setY(button.y + 0.04);
  const down = button.clone().setY(button.y - 0.004);
  const seg = (dur, point, arc) => hand.push({
    dur: dur * speed,
    hand: (u, h, from) => h.toward(u, from, { ...h.tap(point), arc }),
  });
  seg(quick ? 80 : 170, up, quick ? 0.04 : 0.06);
  seg(quick ? 30 : 60, down, 0);
  hand.push({ dur: 0, cue: contact });
  seg(90, up, 0);
  goHome(hand, 300);
}

/**
 * One side of a handshake. Both sides run the same clock from the same frame: whoever offers is
 * there first, and from the clasp on the two wrists move by the same amounts, so they stay locked.
 */
export function playHandshake(hand, clasp, delay, lean, arc = 0.13) {
  const { rig } = hand;
  const short = clasp.wrist.clone().addScaledVector(clasp.dir, -0.055);
  short.y += 0.012;
  const open = (wrist) => ({ wrist, quat: clasp.quat, pose: clasp.open });
  const held = { wrist: clasp.wrist, quat: clasp.quat, pose: clasp.pose };
  const seg = (dur, move, back) => hand.push({ dur, solid: true, shake: true, lean: back ? 0 : lean, hand: move });
  if (delay) seg(delay);
  seg(550 - delay * 0.6, (u, h, from) => {
    h.toward(u, from, { ...open(short), arc });
    h.quat.slerpQuaternions(from.quat, clasp.quat, smooth(0.4, 1, u)); // the thumb comes up once the arm is out
  });
  seg(150, (u, h, from) => h.toward(u, from, open(clasp.wrist)));
  seg(100 - delay * 0.4);
  seg(220, (u, h, from) => h.toward(u, from, held));
  seg(900, (u, h) => {
    h.toward(1, held, held);
    h.wrist.y += 0.022 * Math.sin(u * Math.PI * 5) * (1 - 0.6 * u); // two and a half, dying away
  });
  seg(160, (u, h, from) => h.toward(u, from, open(clasp.wrist)));
  seg(150, (u, h, from) => h.toward(u, from, open(short)));
  seg(480, (u, h, from) => {
    h.toward(u, from, { ...h.home(), arc: 0.13 });
    h.quat.slerpQuaternions(from.quat, h.restQuat, smooth(0.3, 1, u)); // turns palm down on the way in, not at once
  }, true);
}

// ---------------------------------------------------------------- a draw, offered and answered

/** A hand held out at `at`: thumb up, palm sideways, waiting with a little life in it. */
export function playOffer(hand, clasp, at, lean) {
  const goal = { wrist: at, quat: clasp.quat, pose: clasp.open };
  const flags = { solid: true, shake: true, lean };
  hand.push({ ...flags, dur: 500, hand: (u, h, from) => {
    h.toward(u, from, { ...goal, arc: 0.1 });
    h.quat.slerpQuaternions(from.quat, clasp.quat, smooth(0.4, 1, u)); // the thumb comes up once the arm is out
  } });
  const wait = { ...flags, dur: Infinity, hand: (u, h) => { // until something else wants the hand
    const t = wait.t / 1000;
    h.toward(1, goal, goal);
    h.wrist.x += 0.003 * Math.sin(1.3 * t);
    h.wrist.y += 0.005 * Math.sin(2.1 * t);
  } };
  hand.push(wait);
}

/** Back to the table from wherever a gesture left the hand. */
export function playHome(hand, dur = 450) {
  hand.push({ dur, solid: true, shake: true, hand: (u, h, from) => h.toward(u, from, { ...h.home(), arc: 0.05 }) });
}

/** Knocked aside: the offered hand is carried outward and back, fingers swung away, then goes home. */
export function playPushed(hand) {
  const out = Math.sign(hand.wrist.x), fwd = hand.person.fwd;
  let to = null;
  hand.push({ dur: 130, solid: true, shake: true, hand: (u, h, from) => {
    to ??= {
      wrist: from.wrist.clone().addScaledVector(fwd, -0.035).add(V().set(out * 0.09, 0.008, 0)),
      quat: Q().setFromAxisAngle(UP, out * fwd.z * 0.6).multiply(from.quat),
    };
    const e = 1 - (1 - u) ** 2; // all the speed is taken from the blow
    h.wrist.lerpVectors(from.wrist, to.wrist, e);
    h.quat.slerpQuaternions(from.quat, to.quat, e);
    for (let i = 0; i < 15; i++) h.pose[i].slerpQuaternions(from.pose[i], h.rig.rest[i], e * 0.5);
  } });
  playHome(hand, 520);
}

/**
 * A light swat at an offered hand: in beside it, outward through `point` with the back of the fingers
 * leading, and home. `hit` fires as it lands; `missed` if the swing is cut short or lands.
 */
export function playSwat(hand, point, hit, missed, lean, wait = 0) {
  const { person, rig } = hand;
  // the fingers hang down, so that from no side can it be taken for a hand being shaken
  const out = V().set(Math.sign(point.x), 0, 0), dir = person.fwd.clone().multiplyScalar(0.6).setY(-0.8).normalize();
  const quat = rig.orient(rig.fLocal, rig.nLocal, dir, out.clone().negate(), Q()); // the palm faces back to the middle
  const wrist = point.clone().addScaledVector(dir, -0.085).addScaledVector(out, -0.022);
  const at = (side, up) => ({ wrist: wrist.clone().addScaledVector(out, side).addScaledVector(UP, up), quat, pose: rig.slap });
  const seg = (dur, move, extra) => hand.push({ dur, solid: true, shake: true, lean, hand: move, ...extra });
  const ready = at(-0.13, 0.03);
  seg(190 + wait, (u, h, from) => {
    h.toward(u, from, ready);
    h.wrist.y = from.wrist.y + (ready.wrist.y - from.wrist.y) * (1 - (1 - u) ** 3); // up before out, over your own men
  });
  seg(100, (u, h, from) => { h.wrist.lerpVectors(from.wrist, wrist, u * u); h.wrist.y += 0.012 * Math.sin(Math.PI * u); }, { cue: missed, hit });
  seg(130, (u, h, from) => h.wrist.lerpVectors(from.wrist, at(0.065, 0.01).wrist, 1 - (1 - u) ** 2));
  seg(420, (u, h, from) => {
    const home = h.home();
    h.toward(u, from, home);
    h.wrist.y = from.wrist.y + (home.wrist.y - from.wrist.y) * u ** 3; // back over the men before it comes down
  }, { lean: 0 });
}

// ---------------------------------------------------------------- play-fighting

/** Out of the way over the board and back to the table: `ms` in all. */
export function retreat(hand, ms) {
  const { person, rig } = hand;
  const clear = () => {
    const at = worldPos(rig.upper, V()).addScaledVector(person.fwd, 0.16);
    at.x = (hand.S === 'R' ? person.right.x : -person.right.x) * 0.34;
    at.y = Math.max(at.y, 1.04);
    return { wrist: at, quat: hand.restQuat, pose: rig.rest };
  };
  const back = (to, part) => hand.push({ dur: ms / 2, strike: true, solid: true, home: true, lunge: 0, hand: (u, h, from) => {
    h.toward(u, from, to(h));
    h.align = Math.min(h.align, 1 - part - u / 2);
  } });
  back(clear, 0);
  back((h) => ({ ...h.home(), arc: 0.05 }), 0.5);
}

/**
 * An open-handed slap across the table: draw back 200 ms, swing 190, then one arc on past the face
 * and home, 190 + 320. `target()` says, every frame, where the palm lands (`point`), which way the
 * struck surface faces (`normal`) and where the fingers lie on it (`fingers`). `screen(x, y, far)`,
 * given for the one who sees through the striker's eyes, places a point in their picture, `x` toward
 * the swinging side. With `punch` it is a comic hook: the same road, a fist, knuckles first.
 */
export function playSlap(hand, target, hit, { short = false, lunge = 1, screen, punch = false } = {}) {
  const struck = punch ? hand.rig.fist : hand.rig.slap;
  const { person, rig } = hand;
  const side = person.right.clone().multiplyScalar(hand.S === 'R' ? 1 : -1), fwd = person.fwd;
  const k = short ? 0.6 : 1;
  /** The hand with its fingers along `along`, its palm turned as far toward `into` as that allows. */
  const palm = (along, into) => {
    along.normalize();
    return rig.orient(rig.fLocal, rig.nLocal, along, into.addScaledVector(along, -into.dot(along)).normalize(), Q());
  };
  const turned = palm(fwd.clone().setY(0.7), side.clone().multiplyScalar(screen ? -0.35 : -1).addScaledVector(fwd, 0.9));
  const from3 = (start, s, f, up) => start.addScaledVector(side, s).addScaledVector(fwd, f).addScaledVector(UP, up);
  const shoulder = () => worldPos(rig.upper, V());
  const wound = () => (screen ? screen(0.6, -0.3, 0.46) : from3(shoulder(), 0.2 * k, 0.2, -0.02));
  const contact = () => {
    const { point, normal, fingers } = target();
    if (!punch) {
      const along = fingers.clone().normalize();
      return { wrist: point.clone().addScaledVector(along, -0.068), quat: palm(along, normal.clone().negate()) };
    }
    // the forearm's own line, curling in: a wrist cannot lay the knuckles across it
    const along = point.clone().sub(shoulder()).normalize().addScaledVector(side, -0.3).normalize();
    const quat = palm(along, UP.clone().negate());
    // your own fist is near your eye, where a centimetre off is a face missed: its knuckles go on the line exactly
    return { wrist: screen ? point.clone().sub(rig.knuckle.clone().applyQuaternion(quat)) : point.clone().addScaledVector(along, -0.098), quat };
  };
  const bend = (a, c, b, e, out) => out.copy(a).multiplyScalar((1 - e) ** 2).addScaledVector(c, 2 * e * (1 - e)).addScaledVector(b, e * e);
  const seg = (dur, move, extra) => hand.push({ dur, strike: true, solid: true, lunge, hand: move, ...extra });
  hand.gave?.identity();
  // the free hand goes to the table beside the board and takes the weight
  const free = person.other;
  const prop = free.restWrist.clone().addScaledVector(fwd, 0.09);
  prop.x = -side.x * 0.33;
  const lean = (dur, to) => free.push({ dur, prop: true, hand: (u, h, from) => h.toward(u, from, { ...to(h), arc: 0.04 }) });
  if (lunge > 0) {
    lean(200, (h) => ({ wrist: prop, quat: h.restQuat, pose: h.rig.rest }));
    free.push({ dur: 380, prop: true });
    lean(320, (h) => h.home());
  }
  hand.align = 0;
  seg(200, (u, h, from) => {
    h.toward(u, from, { wrist: wound(), quat: turned, pose: struck, arc: 0.03 });
    h.align = minJerk(u);
  });
  // out and round, gathering speed, so it crosses the cheek sideways and at its fastest
  seg(190, (u, h, from) => {
    const to = contact();
    if (h.gave && (punch || !screen)) { // the knuckles are what lands: where the wrist has to give, the arm carries it so they stay on the spot
      const k = rig.knuckle.clone().applyQuaternion(to.quat);
      to.wrist.addScaledVector(k.sub(k.clone().applyQuaternion(h.gave)), u);
    }
    bend(from.wrist, to.wrist.clone().addScaledVector(side, 0.17 * k), to.wrist, u ** 1.42, h.wrist);
    h.quat.slerpQuaternions(turned, to.quat, smooth(0.15, 0.85, u));
    h.align = 1;
  }, { hit });
  // on past the face without a stop: out in front of it, down across, and home, slowing all the way
  let path = null;
  const follow = (g0, g1) => (u, h, from) => {
    path ??= {
      at: from.wrist, quat: from.quat,
      // down and out from under the nose: the head is turning into the hand's old line
      c1: screen ? screen(0.02, -0.06, 0.43) : from3(from.wrist.clone(), 0.06 * k, -0.11, -0.1),
      c2: screen ? screen(-0.35, -0.4, 0.46) : from3(from.wrist.clone(), -0.18 * k, -0.24, -0.22),
      across: punch ? from.quat : palm(side.clone().multiplyScalar(0.2).addScaledVector(fwd, 0.5).setY(-0.8), side.clone().negate()),
    };
    const g = g0 + (g1 - g0) * u, t = 1 - (1 - g) ** 2, s = 1 - t, home = h.home();
    h.wrist.copy(path.at).multiplyScalar(s * s * s).addScaledVector(path.c1, 3 * s * s * t)
      .addScaledVector(path.c2, 3 * s * t * t).addScaledVector(home.wrist, t * t * t);
    if (t < 0.4) h.quat.slerpQuaternions(path.quat, path.across, smooth(0, 0.28, Math.min(t, 0.28)));
    else h.quat.slerpQuaternions(path.across, home.quat, smooth(0.4, 0.95, t));
    for (let i = 0; i < 15; i++) h.pose[i].slerpQuaternions(struck[i], rig.rest[i], smooth(0.05, 0.45, t)); // the hand loosens
    h.align = 1 - smooth(0.3, 1, g);
  };
  seg(190, follow(0, 190 / 510));
  seg(320, follow(190 / 510, 1), { home: true, lunge: 0 });
}

export { worldPos };
