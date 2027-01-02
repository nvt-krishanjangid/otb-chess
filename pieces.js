// The set's own finish: new tops that tell the king and queen apart, and polished wood.
// THREE is handed in, so the geometry can be checked outside a browser.

// ---------------------------------------------------------------- crowns

// A patch of plain wood in each piece's own texture (the atlas is shared by one colour's set), so the
// new parts are the same turned wood as the rest. Found inside the king's body and the queen's neck.
const WOOD = { K: [0.479, 0.56, 0.244, 0.375], Q: [0.36, 0.419, 0.642, 0.852] };

/**
 * A soft-edged bar from `a` to `b`: superellipse rings [[t, half width along `side`, half width across]].
 * Both ends are closed. Adds to `out`.
 */
function loft(THREE, out, [u0, u1, v0, v1], a, b, side, rings, { power = 4, n = 16 } = {}) {
  const from = new THREE.Vector3(...a).multiplyScalar(0.001), axis = new THREE.Vector3(...b).multiplyScalar(0.001).sub(from);
  const u = new THREE.Vector3(...side).normalize(), v = axis.clone().cross(u).normalize();
  const first = out.position.length / 3, p = new THREE.Vector3();
  const corner = (c) => Math.sign(c) * Math.abs(c) ** (2 / power);
  const vertex = (at, t, i) => {
    out.position.push(at.x, at.y, at.z);
    out.uv.push(u0 + (u1 - u0) * Math.abs((2 * i) / n - 1), v0 + (v1 - v0) * t); // mirrored round, so no seam
  };
  for (const [t, wide, deep] of rings) {
    for (let i = 0; i < n; i++) {
      const angle = (2 * Math.PI * i) / n;
      p.copy(from).addScaledVector(axis, t).addScaledVector(u, corner(Math.cos(angle)) * wide * 0.001).addScaledVector(v, corner(Math.sin(angle)) * deep * 0.001);
      vertex(p, t, i);
    }
  }
  const last = first + (rings.length - 1) * n;
  for (let r = first; r < last; r += n) {
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      out.index.push(r + i, r + j, r + n + j, r + i, r + n + j, r + n + i);
    }
  }
  for (const [ring, t, turn] of [[first, rings[0][0], -1], [last, rings.at(-1)[0], 1]]) {
    const centre = out.position.length / 3;
    vertex(p.copy(from).addScaledVector(axis, t), t, 0);
    for (let i = 0; i < n; i++) out.index.push(centre, ring + (turn > 0 ? i : (i + 1) % n), ring + (turn > 0 ? (i + 1) % n : i));
  }
}

/** A ball of radius r (mm) at height y on the axis, or beside it. */
function ball(THREE, out, wood, [x, y, z], r) {
  const rings = [-0.95, -0.7, -0.35, 0, 0.35, 0.7, 0.95].map((h) => [(h + 1) / 2, r * Math.sqrt(1 - h * h), r * Math.sqrt(1 - h * h)]);
  loft(THREE, out, wood, [x, y - r, z], [x, y + r, z], [1, 0, 0], rings, { power: 2 });
}

/** A cross pattee in the round: arms flaring from a boss, to all four sides and upward. */
function cross(THREE, out, wood) {
  // the collar it stands on, closing the neck the old cross was cut from
  loft(THREE, out, wood, [0, 82, 0], [0, 86, 0], [1, 0, 0], [[0, 4.2, 4.2], [0.3, 5.6, 5.6], [0.7, 5.6, 5.6], [1, 3.4, 3.4]], { power: 2, n: 24 });
  const heart = [0, 94.5, 0];
  const arm = (to, side, wide, deep) => loft(THREE, out, wood, heart, to, side, [
    [0, 2 * wide, 2 * deep], [0.35, 2.1 * wide, 2.1 * deep], [0.65, 2.9 * wide, 2.9 * deep], [0.9, 4.1 * wide, 4.1 * deep], [1, 3.7 * wide, 3.7 * deep],
  ]);
  arm([0, 104.2, 0], [1, 0, 0], 1.05, 1);
  arm([0, 85, 0], [1, 0, 0], 0.95, 0.95); // the foot
  // the level arms: wider seen from above than they are tall
  arm([11.4, 94.5, 0], [0, 0, 1], 1.05, 0.85);
  arm([-11.4, 94.5, 0], [0, 0, 1], 1.05, 0.85);
  arm([0, 94.5, 11.4], [1, 0, 0], 1.05, 0.85);
  arm([0, 94.5, -11.4], [1, 0, 0], 1.05, 0.85);
  ball(THREE, out, wood, heart, 3);
}

/** A turned coronet: one thick flared cup, its rim in soft scallops, round a dome and a small ball. */
function coronet(THREE, out, [u0, u1, v0, v1]) {
  // the section, from the axis out, up the wall, over the lip and back in: [radius, height] (mm), then
  // how far each moves out and up on a scallop
  const section = [
    [0, 75.6, 0, 0], [12.6, 75.6, 0, 0], [14.45, 77, 0, 0], [14.6, 79, 0.3, 0], [15, 81.2, 0.8, 0.9], [15.3, 82.6, 1.3, 2.1],
    [15.1, 83.4, 1.4, 2.5], [14, 84, 1.3, 2.7], [12.8, 83.6, 1, 2.6], [12, 82.6, 0.8, 2.4], [11.4, 80.8, 0.4, 0.7], [10.8, 79, 0, 0],
    [7.8, 78.6, 0, 0], [7.4, 80.2, 0, 0], [6.4, 82.4, 0, 0], [4.4, 84.2, 0, 0], [2.3, 85.2, 0, 0], [1.9, 86.4, 0, 0], [0, 86.6, 0, 0],
  ];
  const around = 108, first = out.position.length / 3; // twelve steps to a scallop
  let length = 0;
  const along = section.map(([r, y], k) => (k ? (length += Math.hypot(r - section[k - 1][0], y - section[k - 1][1])) : 0));
  for (let k = 0; k < section.length; k++) {
    const [r, y, wider, taller] = section[k];
    for (let i = 0; i < around; i++) {
      const angle = (2 * Math.PI * i) / around;
      // rounded on top, with a softened notch between one scallop and the next
      const lobe = (Math.sqrt(Math.sin(4.5 * angle) ** 2 + 0.08) - Math.sqrt(0.08)) / (Math.sqrt(1.08) - Math.sqrt(0.08));
      const radius = (r + wider * lobe) * 0.001;
      out.position.push(radius * Math.cos(angle), (y + taller * lobe) * 0.001, radius * Math.sin(angle));
      out.uv.push(u0 + (u1 - u0) * Math.abs((2 * i) / around - 1), v0 + (v1 - v0) * (along[k] / length));
    }
  }
  for (let k = 0; k + 1 < section.length; k++) {
    for (let i = 0; i < around; i++) {
      const a = first + k * around + i, b = first + k * around + ((i + 1) % around);
      out.index.push(a, a + around, b + around, a, b + around, b);
    }
  }
  ball(THREE, out, [u0, u1, v0, v1], [0, 88.6, 0], 3);
}

/** The mesh without its triangles reaching over `cut` (mm), plus the parts `build` adds. */
function remodel(THREE, mesh, cut, wood, build) {
  const old = mesh.geometry, position = old.attributes.position;
  const added = { position: [], uv: [], index: [] };
  build(THREE, added, wood);
  const crown = new THREE.BufferGeometry();
  crown.setAttribute('position', new THREE.Float32BufferAttribute(added.position, 3));
  crown.setIndex(added.index);
  crown.computeVertexNormals();
  const geometry = new THREE.BufferGeometry();
  for (const [name, size, extra] of [['position', 3, added.position], ['normal', 3, crown.attributes.normal.array], ['uv', 2, added.uv]]) {
    const values = new Float32Array(position.count * size + extra.length);
    const source = old.attributes[name];
    for (let i = 0; i < position.count; i++) for (let k = 0; k < size; k++) values[i * size + k] = source.getComponent(i, k);
    values.set(extra, position.count * size);
    geometry.setAttribute(name, new THREE.BufferAttribute(values, size));
  }
  const index = [], from = old.index.array;
  for (let i = 0; i < from.length; i += 3) {
    if ([0, 1, 2].every((k) => position.getY(from[i + k]) <= cut / 1000)) index.push(from[i], from[i + 1], from[i + 2]);
  }
  for (const i of added.index) index.push(i + position.count);
  geometry.setIndex(index);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  mesh.geometry = geometry;
  old.dispose();
  // the scene reads the height from here: the king's fall, and how high a man reaches
  let top = 0;
  for (const i of index) top = Math.max(top, geometry.attributes.position.getY(i));
  mesh.userData.h = top;
}

/** Call once on the set as loaded, before any man is made from it. Grip, body and base stay as they are. */
export function reshapeTops(THREE, parts) {
  for (const c of 'wb') {
    remodel(THREE, parts[`${c}K`], 83, WOOD.K, cross);
    remodel(THREE, parts[`${c}Q`], 78.5, WOOD.Q, coronet);
  }
}

// ---------------------------------------------------------------- finish

// Multipliers on the textures, channel by channel: the dark one is strongly red (cocoa) and the light
// one pinkish, so scaling all three alike cannot give ebony and boxwood.
const TINT = { w: [0.92, 0.86, 0.5], b: [0.17, 0.36, 1.0] };

// Whatever lights it paints a polished black man its own colour: olive under grass and a low sun, brown
// under lamps. So the finished pixel keeps only a trace of colour, the same in every place.
function ebony(shader) {
  shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `outgoingLight = mix( vec3( luminance( outgoingLight ) ), outgoingLight, 0.12 );
#include <opaque_fragment>`);
}

/** French-polished wood on one man's own material, over the tone already chosen for him. */
export function polish(material, color) {
  if (color === 'b') material.onBeforeCompile = ebony;
  const [r, g, b] = TINT[color];
  material.color.r *= r;
  material.color.g *= g;
  material.color.b *= b;
  material.roughness = 0.8;
  // on black the broad sheen of the base layer only greys it: the clear coat carries the gloss
  material.specularIntensity = color === 'b' ? 0.1 : 0.8;
  material.clearcoat = 0.75;
  material.clearcoatRoughness = 0.07 + Math.random() * 0.04;
}
