// Renderer, room, light, board, clock, camera and the public view (see docs/interfaces.md).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { GroundedSkybox } from 'three/addons/objects/GroundedSkybox.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import {
  Person, fitView, framePoints, clockAt, arrange, BOARD, SEAT, minJerk, goHome, playMove, playQuick, playOwnPromotion,
  playPress, playHandshake, solveShake, playSlap, retreat, worldPos, playOffer, playSwat, playPushed, playHome, playRub, STING,
} from './players.js';
import { polish, reshapeTops } from './pieces.js';
import { PLACES, PEOPLE, DEFAULT_PLACE, DEFAULT_PEOPLE } from './catalog.js';

const { square: SQ, half: HALF, top: TOP } = BOARD;
const TOP_EYE = 1.1; // metres over the board, seen from above: far enough that the men at the edges barely lean
const TABLE = 0.76;
const TIERS = {
  high: { dpr: [1.5, 1.35, 1.2, 1.1, 1.0], post: true, ao: true, shadow: 2048 },
  medium: { dpr: [1.25, 1.1, 1.0], post: true, ao: false, shadow: 2048 },
  low: { dpr: [1.5, 1.25, 1.0], post: false, ao: false, shadow: 1024 },
};
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const UP = V(0, 1, 0);
const clamp = THREE.MathUtils.clamp;
const rad = THREE.MathUtils.degToRad;
const smooth = (a, b, x) => THREE.MathUtils.smoothstep(x, a, b);
const other = (c) => (c === 'w' ? 'b' : 'w');

// who sits where: the human at +z, the opponent at -z, each pressing the clock with the hand on its side
const SEATS = {
  near: { fwdZ: -1, z: SEAT.nearZ, hand: 'R', restZ: 0.458 },
  far: { fwdZ: 1, z: -SEAT.farZ, hand: 'L', restZ: -0.458 },
};
const entryOf = (list, id, fallback) => list.find((e) => e.id === id) || list.find((e) => e.id === fallback);

function canvasTexture(size, draw, srgb = true) {
  const c = document.createElement('canvas');
  [c.width, c.height] = Array.isArray(size) ? size : [size, size];
  draw(c.getContext('2d'), c.width, c.height);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
const radial = (stops) => canvasTexture(128, (g, w) => {
  const r = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
  for (const [at, colour] of stops) r.addColorStop(at, colour);
  g.fillStyle = r;
  g.fillRect(0, 0, w, w);
});

// ---------------------------------------------------------------- assets

const url = (path) => new URL(path, import.meta.url).href;

/** A texture whose download reports as it goes (an <img> reports nothing until it is done). */
async function loadPhoto(path, onProgress) {
  const src = URL.createObjectURL(await new THREE.FileLoader().setResponseType('blob').loadAsync(url(path), onProgress));
  try {
    return await new THREE.TextureLoader().loadAsync(src);
  } finally {
    URL.revokeObjectURL(src);
  }
}

/** The two files of a place: its photograph (half size on a phone) and its light. */
async function loadPlace(entry, small, onProgress = () => {}) {
  const got = [0, 0]; // without a length from the server, each chunk still moves the number
  const step = (i) => (e) => { got[i] = e.total ? e.loaded / e.total : e.loaded / (e.loaded + 5e5); onProgress(0.75 * got[0] + 0.25 * got[1]); };
  const [photo, light] = await Promise.allSettled([
    loadPhoto((small && entry.photoLow) || entry.photo, step(0)),
    new HDRLoader().loadAsync(url(entry.light), step(1)),
  ]);
  if (photo.status !== 'fulfilled' || light.status !== 'fulfilled') {
    photo.value?.dispose();
    throw photo.reason || light.reason;
  }
  return { entry, photo: photo.value, light: light.value };
}

async function loadAssets(onProgress, small, place, people) {
  const sizes = { set: 3.4, near: 4, far: 4.2, place: 1.8 };
  const done = Object.fromEntries(Object.keys(sizes).map((k) => [k, 0]));
  const total = Object.values(sizes).reduce((a, b) => a + b);
  const report = () => onProgress(Math.min(0.95, (Object.keys(sizes).reduce((a, k) => a + done[k] * sizes[k], 0) / total) * 0.95));
  const track = (key, promise) => promise.then((out) => { done[key] = 1; report(); return out; });
  const gltf = new GLTFLoader();
  const model = small ? '.low.glb' : '.glb'; // phones download half-size textures
  const load = (key, file) => track(key, gltf.loadAsync(url(`./assets/${file}${model}`), (e) => {
    if (e.total) { done[key] = e.loaded / e.total; report(); }
  }));
  const room = (entry) => loadPlace(entry, small, (f) => { done.place = f * 0.9; report(); });
  const [set, near, far, first] = await Promise.all([
    load('set', 'set'), load('near', people.near.file), load('far', people.far.file),
    // a place that will not load is not the end of the game: the living room is tried next
    track('place', room(place).catch((error) => {
      if (place.id === DEFAULT_PLACE) throw error;
      console.warn(error);
      return room(entryOf(PLACES, DEFAULT_PLACE));
    })),
  ]);
  return { set, near, far, first };
}

// ---------------------------------------------------------------- materials

const dressed = new Map();
function dress(mesh, fn) {
  const old = mesh.material;
  if (!dressed.has(old)) {
    const next = fn(old);
    dressed.set(old, next);
    dressed.set(next, next);
  }
  mesh.material = dressed.get(old);
}

/** Frees what one person holds on the graphics card. `shared` is the room light, which stays. */
function free(root, shared) {
  const materials = new Set();
  root.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry.dispose();
    o.skeleton?.dispose();
    for (const m of [o.material].flat()) materials.add(m);
  });
  for (const [old, next] of dressed) {
    if (!materials.has(next)) continue;
    materials.add(old);
    dressed.delete(old);
  }
  for (const m of materials) {
    for (const v of Object.values(m)) {
      if (!v?.isTexture || v === shared) continue;
      v.dispose();
      v.source.data?.close?.();
    }
    m.dispose();
  }
}

const physical = (old, extra) => Object.assign(new THREE.MeshPhysicalMaterial({
  name: old.name, map: old.map, normalMap: old.normalMap, roughnessMap: old.roughnessMap,
  roughness: old.roughnessMap ? 1 : old.roughness, metalness: old.metalness, color: old.color,
}), extra);

/**
 * The player's own sleeve and hand thin out where they would cover a square that matters.
 * Alpha-to-coverage keeps it order independent.
 */
/**
 * The own arm: where it covers the board it turns see-through while the hand is working, except the
 * hand on the man. Near the shoulder it dissolves, so no torn geometry is ever seen.
 */
function seeThrough(material, sleeves) {
  const uniforms = {
    uPale: { value: sleeves === 'bare' ? 0 : 0.6 }, uFade: { value: 0 }, uSolid: { value: 0 }, uGrip: { value: new THREE.Vector3() },
    uCut: { value: new THREE.Vector2() }, uMeasure: { value: 0 },
  };
  material.transparent = true;
  material.forceSinglePass = true;
  material.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, uniforms);
    s.vertexShader = withArm(s.vertexShader);
    s.fragmentShader = s.fragmentShader
      .replace('void main() {', `uniform vec3 uGrip;
uniform float uFade, uSolid, uMeasure, uPale;
uniform vec2 uCut; // right and left arm
varying vec3 vArm; // arm's share, metres along it from the shoulder, which arm
// does the eye's ray through this point of the arm go on to meet the board (at height y)?
float overBoard(vec3 ray, float y, float farthest) {
  if (ray.y >= 0.0) return 0.0;
  vec2 p = cameraPosition.xz + ray.xz * ((y - cameraPosition.y) / ray.y);
  // thins out over the frame and the table beside it, so there is no edge to see
  return (1.0 - smoothstep(0.279, 0.35, max(abs(p.x), abs(p.y)))) * (1.0 - smoothstep(farthest - 0.04, farthest + 0.04, p.y * sign(cameraPosition.z)));
}
void main() {`)
      .replace('#include <dithering_fragment>', `#include <dithering_fragment>
        vec3 at = -vViewPosition;
        float keep = 1.0;
        if (uFade > 0.0) {
          vec3 ray = at * mat3(viewMatrix); // from view space back to the world
          // the board itself, plus the heads of the far ranks which stand above its far edge
          float cover = max(overBoard(ray, ${TOP.toFixed(4)}, 1.0), overBoard(ray, ${(TOP + 0.08).toFixed(4)}, -0.17));
          // the hand on the man stays solid and thins out along the wrist into the sleeve
          float hand = uSolid * (1.0 - smoothstep(0.12, 0.21, distance(at, uGrip)));
          float thin = uFade * cover * (1.0 - hand);
          // about a third through the middle, denser toward the outline so it still reads as a hand
          float rim = 1.0 - abs(dot(normal, normalize(vViewPosition)));
          keep = mix(1.0, 0.36 + 0.38 * rim * rim, thin);
          float pale = smoothstep(0.25, 0.65, dot(gl_FragColor.rgb, vec3(0.299, 0.587, 0.114)));
          gl_FragColor.rgb *= 1.0 - uPale * thin * pale; // a white cuff must not glow through
        }
        ${ARM_ONLY}
        if (uCut.x != 0.0) keep *= smoothstep(0.1, 0.12, length(at));
        if (keep < 0.02) discard;
        gl_FragColor.a = keep;
        if (uMeasure > 0.5) gl_FragColor.rgb = vec3(1.0);`);
  };
  material.customProgramCacheKey = () => 'see-through';
  return uniforms;
}

// drop your own shoulders and lapels, and the sleeve above the cut (both passes of the arm)
const ARM_ONLY = 'if (uCut.x != 0.0 && (vArm.x < 0.5 || vArm.y < (vArm.z < 0.5 ? uCut.x : uCut.y))) discard;';
const withArm = (vertex) => `attribute vec3 aArm;
varying vec3 vArm;
${vertex.replace('#include <begin_vertex>', '#include <begin_vertex>\n vArm = aArm;')}`;

/**
 * For your own view, per vertex: how much it moves with an arm (upper arm down, against collar and
 * back), how far along that arm it lies from the shoulder joint in metres, and which arm (0 right).
 */
function markArms(mesh, rigs) {
  const { skeleton, bindMatrix } = mesh;
  const { skinIndex, skinWeight, position } = mesh.geometry.attributes;
  const at = (bone) => V().setFromMatrixPosition(skeleton.boneInverses[skeleton.bones.indexOf(bone)].clone().invert());
  const arms = [rigs.R, rigs.L].map((rig) => {
    const shoulder = at(rig.upper), axis = at(rig.fore).sub(shoulder), metres = rig.a / axis.length();
    return {
      shoulder, axis: axis.normalize(), metres,
      own: skeleton.bones.map((bone) => {
        for (let b = bone; b; b = b.parent) if (b === rig.upper) return 1;
        return 0;
      }),
    };
  });
  const out = new Float32Array(position.count * 3), p = V();
  for (let v = 0; v < position.count; v++) {
    const share = arms.map((arm) => [0, 1, 2, 3].reduce((sum, k) => sum + arm.own[skinIndex.getComponent(v, k)] * skinWeight.getComponent(v, k), 0));
    p.fromBufferAttribute(position, v).applyMatrix4(bindMatrix);
    // collar and back belong to neither arm: take the nearer one, they are dropped anyway
    const side = share[0] === share[1] ? +(p.distanceTo(arms[1].shoulder) < p.distanceTo(arms[0].shoulder)) : +(share[1] > share[0]);
    const arm = arms[side];
    out.set([share[0] + share[1], p.sub(arm.shoulder).dot(arm.axis) * arm.metres, side], v * 3);
  }
  mesh.geometry.setAttribute('aArm', new THREE.BufferAttribute(out, 3));
}

/** A depth pass drawn just before the arm, so a see-through arm shows one surface, not its insides. */
function depthFirst(mesh, { uCut }) {
  const under = new THREE.SkinnedMesh(mesh.geometry, new THREE.MeshBasicMaterial({
    colorWrite: false, transparent: true, side: THREE.DoubleSide, forceSinglePass: true,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  }));
  // shown for your own arm only. It must leave out exactly what the arm leaves out, or the inside of
  // the sleeve is hidden behind a part that is never drawn and the table shows through in pieces
  under.material.onBeforeCompile = (s) => {
    s.uniforms.uCut = uCut;
    s.vertexShader = withArm(s.vertexShader);
    s.fragmentShader = `uniform vec2 uCut;\nvarying vec3 vArm;\n${s.fragmentShader.replace('void main() {', `void main() {\n ${ARM_ONLY}`)}`;
  };
  under.material.customProgramCacheKey = () => 'see-through-depth';
  under.name = 'prepass';
  under.bind(mesh.skeleton, mesh.bindMatrix);
  under.position.copy(mesh.position);
  under.quaternion.copy(mesh.quaternion);
  under.scale.copy(mesh.scale);
  under.frustumCulled = false;
  under.visible = false;
  under.renderOrder = 8; // after the board marks, so they show through the arm
  mesh.renderOrder = 9;
  mesh.parent.add(under);
  return under;
}

function dressPeople(person) {
  for (const [part, mesh] of Object.entries(person.parts)) {
    dress(mesh, (old) => {
      if (part === 'head') {
        const skin = physical(old, { specularIntensity: 0.55 });
        skin.normalScale.multiplyScalar(0.4); // at full strength the frown lines read as dirt between the brows
        return skin;
      }
      if (part === 'eyes') {
        return physical(old, { roughness: 0.6, roughnessMap: null, clearcoat: 1, clearcoatRoughness: 0.03, specularIntensity: 0.4 });
      }
      if (part === 'hair') {
        // blended, not cut out: the soft edge covers the unpainted scalp under the cards
        return physical(old, { transparent: true, depthWrite: false, alphaTest: 0.02, side: THREE.DoubleSide, specularIntensity: 0.15, roughness: 0.85 });
      }
      const m = physical(old, { sheen: 0.35, sheenColor: new THREE.Color(0.2, 0.19, 0.18), sheenRoughness: 0.75, specularIntensity: 0.25 });
      if (m.normalMap) m.normalScale.multiplyScalar(1.6); // keep the folds readable
      if (part === 'arms') m.side = THREE.DoubleSide;
      return m;
    });
  }
  return seeThrough(person.parts.arms.material, person.entry.sleeves);
}

/** Her scalp is a smooth shell painted dark, so it ends in a helmet's edge. A few thin, broken
 *  layers over the dark part of it, strands running front to back, give the edge and the hairline
 *  some air. `eye` is the eye height and depth in the head's bind pose. */
function solidCore(hair) {
  // the thick of each strand writes depth first, so layers of cards cannot show through one another
  const material = hair.material.clone();
  Object.assign(material, { transparent: false, depthWrite: true, alphaTest: 0.6 });
  const core = new THREE.SkinnedMesh(hair.geometry, material);
  core.bind(hair.skeleton, hair.bindMatrix);
  core.frustumCulled = false;
  core.receiveShadow = true;
  hair.add(core);
  return core;
}

function fuzz(head, eye) {
  return [1, 2, 3, 4].map((layer) => {
    const material = new THREE.MeshPhysicalMaterial({ map: head.material.map, color: 0xb0b0b0, roughness: 1, specularIntensity: 0.06, transparent: true, depthWrite: false });
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = `varying vec3 vBind;\n${shader.vertexShader}`.replace('#include <begin_vertex>',
        `#include <begin_vertex>\n vBind = position;\n transformed += normalize(objectNormal) * ${(layer * 0.0014).toFixed(4)};`);
      shader.fragmentShader = `varying vec3 vBind;\n${shader.fragmentShader}`.replace('#include <map_fragment>', `#include <map_fragment>
        float strand = fract(sin(dot(floor(vBind * vec3(1100.0, 1100.0, 190.0)), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
        float scalp = max(step(${(eye.y + 0.04).toFixed(4)}, vBind.y), step(vBind.z, ${(eye.z - 0.075).toFixed(4)}) * step(${(eye.y - 0.06).toFixed(4)}, vBind.y));
        scalp *= 1.0 - smoothstep(0.012, 0.035, dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722)));
        if (strand > ${(0.62 - layer * 0.11).toFixed(3)} || scalp < 0.05) discard;
        // mostly where the scalp is seen edge on: face on, the layers would only read as grain
        float edgeOn = 1.0 - 0.75 * smoothstep(0.2, 0.65, abs(dot(normalize(vNormal), normalize(vViewPosition))));
        diffuseColor.a = scalp * edgeOn * ${(0.9 - layer * 0.16).toFixed(3)};`);
    };
    material.customProgramCacheKey = () => `fuzz${layer} ${eye.y.toFixed(4)} ${eye.z.toFixed(4)}`;
    const shell = new THREE.SkinnedMesh(head.geometry, material);
    shell.bind(head.skeleton, head.bindMatrix);
    shell.frustumCulled = false;
    shell.receiveShadow = true;
    head.add(shell);
    return shell;
  });
}

// ---------------------------------------------------------------- depth of field

const FocusShader = {
  uniforms: {
    tDiffuse: { value: null }, tDepth: { value: null }, near: { value: 0.05 }, far: { value: 30 },
    focus: { value: 1.3 }, range: { value: 0.55 }, texel: { value: new THREE.Vector2() }, radius: { value: 7 },
  },
  vertexShader: 'varying vec2 v; void main(){ v = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
  fragmentShader: `
    uniform sampler2D tDiffuse, tDepth; uniform float near, far, focus, range, radius; uniform vec2 texel; varying vec2 v;
    float dist(vec2 p){ float d = texture2D(tDepth, p).x; return near * far / (far - d * (far - near)); }
    // blur in pixels: sharp within 'range' dioptres of 'focus', the way the eye loses the background
    float coc(float z){ float d = 1.0 / z - focus; return clamp((abs(d) - range) * (d > 0.0 ? 0.1 : 1.8), 0.0, 1.0) * radius; }
    void main(){
      float z = dist(v), mine = coc(z);
      vec3 sum = texture2D(tDiffuse, v).rgb; float weight = 1.0;
      if (mine < 0.6) { gl_FragColor = vec4(sum, 1.0); return; }   // in focus: nothing to gather
      for (int i = 1; i <= 16; i++) {
        float r = sqrt(float(i) / 16.0) * radius, a = float(i) * 2.39996;
        vec2 p = v + vec2(cos(a), sin(a)) * r * texel;
        float zp = dist(p), c = coc(zp);
        if (zp > z) c = min(c, mine);   // a blurred background never bleeds over a sharp edge
        float w = smoothstep(r - 1.2, r + 0.4, c);
        sum += texture2D(tDiffuse, p).rgb * w; weight += w;
      }
      gl_FragColor = vec4(sum / weight, 1.0);
    }`,
};

/** Draws the scene multisampled, then applies depth of field while resolving into the chain. */
class SceneFocusPass extends Pass {
  constructor(scene, camera) {
    super();
    this.needsSwap = true;
    this.scene = scene;
    this.camera = camera;
    this.buffer = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4, depthTexture: new THREE.DepthTexture(1, 1) });
    this.material = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(FocusShader.uniforms),
      vertexShader: FocusShader.vertexShader, fragmentShader: FocusShader.fragmentShader,
    });
    this.uniforms = this.material.uniforms;
    this.quad = new FullScreenQuad(this.material);
  }
  setSize(w, h) { this.buffer.setSize(w, h); }
  render(renderer, writeBuffer) {
    renderer.setRenderTarget(this.buffer);
    renderer.render(this.scene, this.camera);
    this.uniforms.tDiffuse.value = this.buffer.texture;
    this.uniforms.tDepth.value = this.buffer.depthTexture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }
  dispose() {
    this.buffer.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

// the red of a blow, over the cheek's own plane (metres: x along the fingers, y toward the thumb, z out):
// soreAmp.x is the print of a hand around the point `at`, soreAmp.y the round flush of a fist around `knot`
const SORE_GLSL = `float soreBar(vec2 p, vec2 a, vec2 b, float r) {
  vec2 d = b - a;
  return length(p - a - d * clamp(dot(p - a, d) / dot(d, d), 0.0, 1.0)) - r;
}
float soreNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec4 h = fract(sin(vec4(dot(i, vec2(12.9898, 78.233)), dot(i + vec2(1, 0), vec2(12.9898, 78.233)),
    dot(i + vec2(0, 1), vec2(12.9898, 78.233)), dot(i + vec2(1, 1), vec2(12.9898, 78.233)))) * 43758.5453);
  return mix(mix(h.x, h.y, f.x), mix(h.z, h.w, f.x), f.y);
}
float soreSide(float z) { return 1.0 - smoothstep(0.03, 0.055, abs(z)); } // not through to the nose or the ear
float sore(vec3 at, vec3 knot) {
  float red = 0.0;
  if (soreAmp.x > 0.0) {
    vec2 q = at.xy;
    float halo = exp(-dot(q, q) / 0.0012);
    float d = (length((q - vec2(-0.019, -0.001)) / vec2(0.02, 0.023)) - 1.0) * 0.021;
    d = min(d, soreBar(q, vec2(-0.004, -0.0185), vec2(0.028, -0.025), 0.0052));
    d = min(d, soreBar(q, vec2(0.0, -0.0065), vec2(0.041, -0.0085), 0.0056));
    d = min(d, soreBar(q, vec2(0.0, 0.0058), vec2(0.043, 0.0082), 0.0056));
    d = min(d, soreBar(q, vec2(-0.004, 0.018), vec2(0.033, 0.024), 0.0052));
    d = min(d, soreBar(q, vec2(-0.028, 0.014), vec2(-0.008, 0.037), 0.006));
    red = soreAmp.x * max(0.9 * (1.0 - smoothstep(-0.0045, 0.0055, d)), 0.3 * halo) * soreSide(at.z);
  }
  if (soreAmp.y > 0.0) { // deepest in the middle, no edge to it
    float r = dot(knot.xy, knot.xy);
    red = max(red, soreAmp.y * min(1.65, 1.45 * exp(-r / 0.00065) + 0.5 * exp(-r / 0.0018)) * soreSide(knot.z));
  }
  return red * (0.86 + 0.28 * soreNoise(at.xy * 260.0));
}
`;

const FinishShader = {
  uniforms: { tDiffuse: { value: null }, time: { value: 0 }, smear: { value: 0 }, flush: { value: new THREE.Vector2() } },
  vertexShader: FocusShader.vertexShader,
  fragmentShader: `uniform sampler2D tDiffuse; uniform float time; uniform float smear; uniform vec2 flush; varying vec2 v;
    void main(){
      vec3 c = texture2D(tDiffuse, v).rgb;
      if (smear > 0.0) {
        vec2 d = vec2(smear, smear * 0.25);
        c = (c + texture2D(tDiffuse, v - d).rgb + texture2D(tDiffuse, v - d * 0.5).rgb
          + texture2D(tDiffuse, v + d * 0.5).rgb + texture2D(tDiffuse, v + d).rgb) / 5.0;
      }
      if (flush.x > 0.0) c = mix(c, c * vec3(1.14, 0.8, 0.78), flush.x * smoothstep(0.55, 1.0, flush.y > 0.0 ? v.x : 1.0 - v.x));
      float n = fract(sin(dot(gl_FragCoord.xy + time * 61.0, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
      float l = dot(c, vec3(0.299, 0.587, 0.114));
      c = mix(c, c * c * (3.0 - 2.0 * c), 0.12);            // a gentle film toe and shoulder
      c += n * (1.2 / 255.0 + 0.026 * l * (1.0 - l));      // fine grain, strongest in mid tones
      gl_FragColor = vec4(c, 1.0);
    }`,
};

// ---------------------------------------------------------------- clock faces

const SEGMENTS = ['abcdef', 'bc', 'abged', 'abgcd', 'fgbc', 'afgcd', 'afgedc', 'abc', 'abcdefg', 'abcdfg'];
function digit(g, n, x, y, w, h, t) {
  const bar = {
    a: [x + t / 2, y, w - t, t], d: [x + t / 2, y + h - t, w - t, t], g: [x + t / 2, y + h / 2 - t / 2, w - t, t],
    f: [x, y + t / 2, t, h / 2 - t], b: [x + w - t, y + t / 2, t, h / 2 - t],
    e: [x, y + h / 2 + t / 2, t, h / 2 - t], c: [x + w - t, y + h / 2 + t / 2, t, h / 2 - t],
  };
  for (const [k, r] of Object.entries(bar)) {
    g.fillStyle = SEGMENTS[n].includes(k) ? '#14180f' : 'rgba(20,24,15,0.07)';
    g.fillRect(...r);
  }
}

export function clockText(ms) {
  const left = Math.max(0, ms);
  if (left < 20000) {
    const tenths = Math.ceil(left / 100);
    return `0:${String(Math.floor(tenths / 10)).padStart(2, '0')}.${tenths % 10}`;
  }
  const s = Math.ceil(left / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function drawLcd(g, w, h, text, label, running, flag) {
  const back = g.createLinearGradient(0, 0, 0, h);
  back.addColorStop(0, '#8f9b82');
  back.addColorStop(1, '#a9b496');
  g.fillStyle = back;
  g.fillRect(0, 0, w, h);
  g.fillStyle = '#2a3022';
  g.font = '600 30px system-ui, sans-serif';
  g.textBaseline = 'top';
  g.fillText(label, 22, 14);
  if (running) {
    g.beginPath();
    g.moveTo(w - 52, 16);
    g.lineTo(w - 26, 30);
    g.lineTo(w - 52, 44);
    g.fill();
  }
  if (flag) g.fillRect(w - 110, 16, 34, 24);
  const widths = [...text].map((c) => (c === ':' || c === '.' ? 30 : 86));
  const sum = widths.reduce((a, b) => a + b);
  const scale = Math.min(1, (w - 40) / sum);
  let x = (w - sum * scale) / 2;
  [...text].forEach((c, i) => {
    const dw = widths[i] * scale;
    g.fillStyle = '#14180f';
    if (c === ':') { g.fillRect(x + 8, 110, 13, 13); g.fillRect(x + 8, 170, 13, 13); }
    else if (c === '.') g.fillRect(x + 6, 200, 13, 13);
    else digit(g, Number(c), x + 7 * scale, 66, dw - 16 * scale, 154, 19 * scale);
    x += dw;
  });
}

// ---------------------------------------------------------------- springs

/** Second-order follower: continuous velocity, quick start, soft landing, a hair of settle. */
function spring(value = 0, w = 10, z = 0.9) {
  return {
    x: value, v: 0, to: value, w,
    step(dt) {
      const n = Math.ceil(dt / (1 / 240));
      const h = dt / n;
      for (let i = 0; i < n; i++) {
        this.v += (this.w * this.w * (this.to - this.x) - 2 * z * this.w * this.v) * h;
        this.x += this.v * h;
      }
      return this.x;
    },
    set(x) { this.x = this.to = x; this.v = 0; },
  };
}

// ---------------------------------------------------------------- view

export default async function createView(canvas, { tier, reducedMotion = false, onProgress = () => {}, place: placeId, people: peopleIds } = {}) {
  const chosen = {
    near: entryOf(PEOPLE, peopleIds?.near, DEFAULT_PEOPLE.near),
    far: entryOf(PEOPLE, peopleIds?.far, DEFAULT_PEOPLE.far),
  };
  const phone = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 700;
  let level = tier || (phone ? 'low' : 'high');
  let dprStep = 0;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  renderer.info.autoReset = false;

  const small = level === 'low';
  const assets = await loadAssets(onProgress, small, entryOf(PLACES, placeId, DEFAULT_PLACE), chosen);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.05, 30);
  const anisotropy = renderer.capabilities.getMaxAnisotropy();

  // ---- the place: its photograph, projected onto a floor and dome around the seated eye, and the
  // light baked from it. Everything else here is uniforms, so changing place compiles nothing
  const backdrop = new THREE.Group();
  scene.add(backdrop);
  let place = null, room = null, envTarget = null, lightMap = null;
  const people = [];
  const grade = { tint: { value: new THREE.Vector3() }, contrast: { value: 1 }, saturation: { value: 1 } };
  /** One mesh, one material: a new place changes its picture, shape and numbers, never a program. */
  function showSky(entry, photo) {
    photo.anisotropy = anisotropy;
    const next = new GroundedSkybox(photo, entry.height, entry.radius, 64);
    if (!room) {
      room = next;
      room.material.onBeforeCompile = (s) => {
        Object.assign(s.uniforms, grade);
        // the jpg holds sqrt(radiance / 4); contrast back, bright parts still bright, then the place's tint
        s.fragmentShader = `uniform vec3 tint; uniform float contrast, saturation;\n${s.fragmentShader}`.replace('#include <map_fragment>', `
          vec3 t = texture2D(map, vMapUv).rgb;
          vec3 c = t * t * 4.0;
          float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
          c = 0.18 * pow(c / 0.18, vec3(contrast)) / (1.0 + 0.1 * c);
          diffuseColor.rgb = mix(vec3(l), c, saturation) * tint;`);
      };
      backdrop.add(room);
    } else {
      room.geometry.dispose();
      room.geometry = next.geometry;
      room.material.map.dispose();
      room.material.map = photo;
      next.material.dispose();
    }
    room.position.set(0, entry.height - 0.005, entry.z);
    room.rotation.y = entry.yaw;
    grade.tint.value.fromArray(entry.grade.tint);
    grade.contrast.value = entry.grade.contrast;
    grade.saturation.value = entry.grade.saturation;
  }
  function bakeRoomLight() {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const stale = envTarget;
    lightMap.mapping = THREE.EquirectangularReflectionMapping;
    envTarget = pmrem.fromEquirectangular(lightMap);
    scene.environment = envTarget.texture;
    for (const p of people) for (const m of skinOf(p)) m.envMap = scene.environment;
    stale?.dispose();
    pmrem.dispose();
    lightMap.dispose(); // the copy on the card; the pixels stay for a lost context
  }
  // head and eyes keep their own handle on the room light, so it can be weaker on skin
  const skinOf = (p) => [p.parts.head.material, p.parts.eyes.material];
  function roomLight(p) {
    for (const m of skinOf(p)) {
      m.envMap = scene.environment;
      m.envMapRotation.copy(scene.environmentRotation);
      m.envMapIntensity = (0.3 * place.env) / 0.62;
    }
  }
  // the baked light lives only on the graphics card, so a lost context takes it along
  const restored = () => {
    for (const p of people) p.sore = null;
    bakeRoomLight();
    renderer.shadowMap.needsUpdate = true;
  };
  canvas.addEventListener('webglcontextrestored', restored);

  // ---- light: the set never changes, only its numbers, or every material would be rebuilt
  const key = new THREE.SpotLight(0xffffff, 1);
  key.target.position.set(0.02, TABLE, -0.05);
  key.castShadow = true;
  key.shadow.bias = -0.00012;
  const rim = new THREE.SpotLight(0xffffff, 1, 0, rad(34), 0.8, 2);
  rim.position.set(1.2, 1.95, -1.5);
  rim.target.position.set(0, 1.1, -0.45);
  const soft = new THREE.SpotLight(0xffffff, 1, 0, rad(34), 1, 2); // window or sky light on faces
  soft.position.set(0.9, 1.75, 1.35);
  soft.target.position.set(0, 1.1, -0.5);
  const faceLight = new THREE.SpotLight(0xffffff, 1, 0, rad(12), 0.85, 2); // shapes whoever sits opposite
  scene.add(key, key.target, rim, rim.target, soft, soft.target, faceLight, faceLight.target);

  // ---- furniture
  const parts = {}, lacquer = new Set(); // lacquer: the two varnished tops
  const bare = { value: 0 }; // 1 where no books lie: the shade baked under them comes off the table
  let tableTop = null;
  assets.set.scene.updateMatrixWorld(true);
  for (const o of [...assets.set.scene.children]) parts[o.name] = o;
  reshapeTops(THREE, parts);
  const still = new THREE.Group();
  scene.add(still);
  assets.set.scene.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = o.receiveShadow = true;
    for (const k of ['map', 'normalMap', 'roughnessMap']) if (o.material[k]) o.material[k].anisotropy = anisotropy;
    const n = o.material.name;
    if (n.startsWith('piece_')) {
      dress(o, (m) => physical(m, { clearcoat: 0.5, clearcoatRoughness: 0.16 }));
    } else if (n === 'board') {
      dress(o, (m) => physical(m, { clearcoat: 0.18, clearcoatRoughness: 0.24, specularIntensity: 0.4 }));
      o.traverse((c) => { c.renderOrder = -2; });
      o.traverse((c) => c.isMesh && lacquer.add(c.material));
    } else if (n === 'table') {
      // low specular: at a grazing angle a glossy top turns into a grey mirror of the windows
      dress(o, (m) => {
        const wood = physical(m, { clearcoat: 0.25, clearcoatRoughness: 0.28, specularIntensity: 0.3 });
        wood.color.setRGB(0.9, 0.84, 0.78); // deeper and warmer, as varnished walnut is
        wood.roughness = 1.25; // or the lamp behind him makes the clock look as if it glows
        wood.onBeforeCompile = (shader) => {
          shader.uniforms.bare = bare;
          shader.vertexShader = `varying vec3 vOnTable;\n${shader.vertexShader}`
            .replace('#include <project_vertex>', '#include <project_vertex>\n vOnTable = (modelMatrix * vec4(transformed, 1.0)).xyz;');
          shader.fragmentShader = `uniform float bare; varying vec3 vOnTable;\n${shader.fragmentShader}`
            .replace('#include <map_fragment>', `#include <map_fragment>
              // tools/prep.py baked this into the sRGB texture: undone in linear light
              vec2 off = max(abs(vOnTable.xz - vec2(-0.473, -0.265)) - vec2(0.072, 0.1), 0.0);
              if (vOnTable.y > ${(TABLE - 0.002).toFixed(3)}) diffuseColor.rgb /= mix(1.0, pow(1.0 - 0.5 * exp(-length(off) / 0.015), 2.2), bare);`);
        };
        return wood;
      });
      tableTop = o.material;
      o.traverse((c) => { c.renderOrder = -2; });
      o.traverse((c) => c.isMesh && lacquer.add(c.material));
    } else if (/brass|metal/i.test(n)) {
      // worn brass, not chrome: a mirror-bright button clips to a white blob under the lamp
      o.material.roughness = 0.55;
      o.material.color.multiplyScalar(0.55);
    } else if (n.startsWith('clockwood')) {
      dress(o, (m) => physical(m, { clearcoat: 0.35, clearcoatRoughness: 0.28, specularIntensity: 0.6 }));
    }
  });
  for (const name of Object.keys(parts)) {
    if (/^(board|table|book\d|sheet|pencil)$/.test(name)) still.add(parts[name]);
  }
  for (const side of [1, -1]) {
    const c = parts.chair.clone();
    c.position.set(0, 0, side * ((side > 0 ? SEAT.nearZ : SEAT.farZ) + 0.055));
    c.rotation.y = side > 0 ? Math.PI : 0;
    still.add(c);
  }

  // ---- reflections: lacquer shows what stands on it. A mirrored twin is drawn straight after the
  // wood and before everything else, faint, and gone a few centimetres below the surface
  const mirrored = new THREE.Group(), shine = { value: 1 }; // shine: 0 once the head is over the board
  scene.add(mirrored);
  function mirrorOf(mesh, strength, depth = 0.075) {
    const surface = { value: TABLE };
    const material = new THREE.MeshBasicMaterial({
      map: mesh.material.map, color: mesh.material.color.clone().multiplyScalar(0.8),
      blending: THREE.CustomBlending, depthTest: false, depthWrite: false,
    });
    material.userData.surface = surface;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.surface = surface;
      shader.uniforms.shine = shine;
      shader.vertexShader = `varying vec3 vW;\n${shader.vertexShader}`
        .replace('#include <project_vertex>', '#include <project_vertex>\n vW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = `uniform float surface, shine; varying vec3 vW;\n${shader.fragmentShader}`
        .replace('#include <dithering_fragment>', `#include <dithering_fragment>
          // only inside the top that does the reflecting: where the eye's ray crosses it
          vec2 hit = abs(mix(cameraPosition, vW, (surface - cameraPosition.y) / (vW.y - cameraPosition.y)).xz);
          bool onBoard = max(hit.x, hit.y) < ${HALF};
          if (surface > ${(TABLE + 0.001).toFixed(3)} ? !onBoard : onBoard || hit.x > 0.55 || hit.y > 0.4) discard;
          gl_FragColor.a = ${strength.toFixed(3)} * shine * (1.0 - smoothstep(0.0, ${depth.toFixed(3)}, surface - vW.y));`);
    };
    material.customProgramCacheKey = () => `mirror${strength}/${depth}`;
    const twin = new THREE.Mesh(mesh.geometry, material);
    twin.renderOrder = -1;
    mirrored.add(twin);
    return twin;
  }
  /** Keeps a twin under its original: reflected in the plane y = height. */
  function reflect(twin, mesh, height) {
    const q = mesh.quaternion;
    twin.material.userData.surface.value = height;
    twin.position.set(mesh.position.x, 2 * height - mesh.position.y, mesh.position.z);
    twin.quaternion.set(-q.x, q.y, -q.z, q.w);
    twin.scale.set(mesh.scale.x, -mesh.scale.y, mesh.scale.z);
    twin.visible = mesh.visible;
  }

  const clockGroup = new THREE.Group();
  const rocker = parts.rocker;
  for (const name of ['clock', 'bezel', 'lcd0', 'lcd1', 'rocker', 'post']) {
    const o = parts[name];
    o.position.x += 0.39;
    o.position.y += TABLE;
    clockGroup.add(o);
  }
  // its own contact shadow, carried along with it
  const clockShade = new THREE.Mesh(new THREE.PlaneGeometry(0.144, 0.241).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({
    map: canvasTexture([128, 256], (g) => { // the rectangle is drawn off the canvas, only its blur lands on it
      g.shadowColor = 'rgba(0,0,0,0.6)';
      g.shadowBlur = 24;
      g.shadowOffsetX = 200;
      g.fillRect(24 - 200, 24, 80, 208);
    }),
    transparent: true, depthWrite: false,
  }));
  clockShade.position.set(0.39, TABLE + 0.0003, 0);
  clockGroup.add(clockShade);
  scene.add(clockGroup);
  const clockShine = new THREE.Group(); // moves with the clock, which a tall window brings nearer
  mirrored.add(clockShine);
  const clockTwin = mirrorOf(parts.clock, 0.2, 0.038); // only its foot: the whole box reads as a ghost
  reflect(clockTwin, parts.clock, TABLE);
  clockShine.add(clockTwin);
  const faces = [parts.lcd0, parts.lcd1].map((mesh) => {
    const tex = canvasTexture([448, 256], () => {});
    tex.flipY = false; // glTF texture coordinates
    mesh.material = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.22, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0.16 });
    mesh.castShadow = false;
    return { g: tex.image.getContext('2d'), tex, key: -1, running: null, colour: '' };
  });

  // ---- floor: soft contact under the furniture, and the key light's shadow on the photo floor
  const catcher = new THREE.Mesh(new THREE.PlaneGeometry(3.6, 3.6), new THREE.ShadowMaterial({ opacity: 0.34, depthWrite: false }));
  catcher.rotation.x = -Math.PI / 2;
  catcher.position.y = 0.002;
  catcher.receiveShadow = true;
  const fade = { value: new THREE.Vector2(100, 101) }; // metres from the table where long shadows die away
  catcher.material.onBeforeCompile = (shader) => {
    shader.uniforms.fade = fade;
    shader.vertexShader = `varying vec2 vOnFloor;\n${shader.vertexShader}`
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n vOnFloor = (modelMatrix * vec4(transformed, 1.0)).xz;');
    shader.fragmentShader = `uniform vec2 fade; varying vec2 vOnFloor;\n${shader.fragmentShader}`
      .replace('#include <fog_fragment>', '#include <fog_fragment>\n gl_FragColor.a *= 1.0 - smoothstep(fade.x, fade.y, length(vOnFloor));');
  };
  const blob = radial([[0, 'rgba(0,0,0,0.62)'], [0.55, 'rgba(0,0,0,0.34)'], [1, 'rgba(0,0,0,0)']]);
  const floorShade = [[0, 0, 1.7, 1.35], [0, SEAT.nearZ + 0.08, 0.85, 0.85], [0, -SEAT.farZ - 0.08, 0.85, 0.85]].map(([x, z, w, d]) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ map: blob, transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, 0.004, z);
    return m;
  });
  scene.add(catcher, ...floorShade);

  /** Puts a loaded place around the table. The old photograph and light are released. */
  function applyPlace({ entry, photo, light }) {
    place = entry;
    showSky(entry, photo);
    renderer.toneMappingExposure = entry.exposure;
    lightMap = light;
    scene.environmentRotation.y = entry.yaw;
    scene.environmentIntensity = entry.env;
    bakeRoomLight();
    for (const p of people) roomLight(p);
    const k = entry.key, az = rad(k.azimuth), el = rad(k.elevation);
    key.position.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).multiplyScalar(k.distance).add(key.target.position);
    key.color.set(k.color);
    Object.assign(key, { intensity: k.intensity, angle: rad(k.angle), penumbra: k.penumbra, decay: k.decay });
    const sun = !k.decay;
    key.shadow.radius = k.softness;
    key.shadow.normalBias = sun ? 0.004 : 0.0025;
    key.shadow.camera.near = Math.max(0.8, k.distance - 2.5);
    key.shadow.camera.far = Math.max(4.5, k.distance + 2.5);
    key.shadow.camera.updateProjectionMatrix();
    for (const [light_, v] of [[rim, entry.rim], [soft, entry.soft], [faceLight, entry.face]]) {
      light_.color.set(v.color);
      light_.intensity = v.intensity;
    }
    // the clock's glass leans toward the board: outdoors its own shine would swallow the digits
    for (const m of [parts.lcd0, parts.lcd1]) m.material.roughness = 0.22 + (1 - entry.gloss) * 0.8;
    catcher.material.opacity = entry.floorShadow;
    catcher.scale.setScalar(sun ? 4.4 / 3.6 : 1);
    fade.value.set(sun ? 1.7 : 100, sun ? 2.2 : 101);
    for (const name of Object.keys(parts)) {
      const prop = /^book\d$/.test(name) ? 'books' : name;
      if (prop === 'books' || prop === 'sheet' || prop === 'pencil') parts[name].visible = entry.props.includes(prop);
    }
    bare.value = entry.props.includes('books') ? 0 : 1;
    renderer.shadowMap.needsUpdate = true;
  }
  applyPlace(assets.first);

  // a new place: fetched while the old one is on screen, swapped at the bottom of a short dip
  let wanted = 0, swap = null;
  const forget = (loaded) => { loaded.photo.dispose(); loaded.light.dispose(); };
  /** Gives up a place that is fetched but not yet shown; the dip goes on and comes back up. */
  function giveUp() {
    if (!swap?.loaded) return;
    forget(swap.loaded);
    swap.loaded = null;
    swap.done();
  }
  async function setPlace(id, onProgress) {
    const call = ++wanted;
    giveUp();
    const entry = entryOf(PLACES, id, place.id);
    if (entry === place) return place.id;
    let loaded;
    try {
      loaded = await loadPlace(entry, small, onProgress);
    } catch (error) {
      console.warn(error);
      return place.id;
    }
    if (call !== wanted) {
      forget(loaded);
      return place.id;
    }
    await new Promise((done) => {
      if (reducedMotion) { applyPlace(loaded); done(); } // a cut
      else swap = { t: swap ? Math.max(0, 1 - Math.abs(1 - swap.t)) : 0, loaded, done };
    });
    return place.id;
  }
  /** 125 ms down, the swap on a black frame, 125 ms up. */
  function dip(dt) {
    if (!swap) return;
    if (swap.t === 1 && swap.loaded) {
      applyPlace(swap.loaded);
      swap.loaded = null;
      swap.done();
    }
    // the black frame is shown once before the swap, and a long frame never jumps the way back
    swap.t = swap.loaded ? Math.min(1, swap.t + dt / 0.125) : swap.t + Math.min(dt, 1 / 30) / 0.125;
    renderer.toneMappingExposure = place.exposure * Math.min(1, Math.abs(1 - swap.t));
    if (swap.t >= 2) swap = null;
  }

  // ---- people
  const under = new Map(), gripAt = V();
  const holes = new Map(), glints = new Map();
  // the scans paint the upper lids nearly black, so a lowered or closing lid read as a hole. Lift the
  // skin that the lid bones carry; `grade` greys and tints a head whose scan is pink and flat
  const skinShader = (mesh, { lift, grey, tint, matte, shade }, sore) => {
    const ids = ['REyeBlinkTop', 'LEyeBlinkTop'].map((n) => mesh.skeleton.bones.findIndex((b) => b.name.endsWith(n)));
    const tone = tint ? `diffuseColor.rgb = mix(vec3(dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722))), diffuseColor.rgb, ${grey}) * vec3(${tint.join(', ')});` : '';
    mesh.material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, sore);
      // the mark sits where it was struck in the bind pose, so it moves with the face; a punch also swells it
      shader.vertexShader = `uniform vec3 soreAt, soreKnot, soreS, soreT, soreN, soreAmp;\nvarying vec3 vSore, vKnot;\n${shader.vertexShader}`
        .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 soreD = position - soreAt, soreK = position - soreKnot;
        vSore = vec3(dot(soreD, soreS), dot(soreD, soreT), dot(soreD, soreN));
        vKnot = vec3(dot(soreK, soreS), dot(soreK, soreT), dot(soreK, soreN));
        if (soreAmp.y > 0.0) transformed += normal * (soreAmp.y * soreAmp.z * 0.0072 * exp(-dot(vKnot, vKnot) / 0.0005));`);
      shader.fragmentShader = `uniform vec3 soreAmp;\nvarying vec3 vSore, vKnot;\n${SORE_GLSL}${shader.fragmentShader}`;
      shader.vertexShader = `varying float vLid;\n${shader.vertexShader}`.replace('#include <skinning_vertex>', `#include <skinning_vertex>
        vLid = dot(skinWeight, vec4(equal(skinIndex, vec4(${ids[0]}.0))) + vec4(equal(skinIndex, vec4(${ids[1]}.0))));`);
      shader.fragmentShader = `varying float vLid;\n${shader.fragmentShader}`.replace('#include <color_fragment>',
        `#include <color_fragment>\n diffuseColor.rgb *= 1.0 + ${lift.toFixed(2)} * smoothstep(0.1, 0.55, vLid);\n ${tone}
        if (soreAmp.x + soreAmp.y > 0.0) diffuseColor.rgb *= mix(vec3(1.0), vec3(1.04, 0.58, 0.56), sore(vSore, vKnot));`);
      // hair painted on the head mesh must not shine like skin: at a grazing angle it went pale grey
      if (matte) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
        float painted = 1.0 - smoothstep(0.035, 0.11, dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722)));
        material.specularColorBlended *= 1.0 - painted;
        material.specularF90 *= 1.0 - painted;`);
      // a face is lit softer than the furniture: the key light's shadow only partly falls on it
      if (shade) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_begin>',
        THREE.ShaderChunk.lights_fragment_begin.replaceAll('.shadowIntensity,', `.shadowIntensity * ${shade.toFixed(2)},`));
    };
    mesh.material.customProgramCacheKey = () => `skin${lift}${tone} ${ids} ${matte} ${shade}`; // bone numbers differ per avatar
  };
  // eyes: a little light of their own, or they are two holes once he looks down, and the small
  // reflection that makes them look wet. `glint` is the eyeball normal (view space) that carries it
  const wetEyes = (p) => {
    const m = p.parts.eyes.material;
    const glint = { value: V(0, 0, 1) };
    glints.set(p, glint.value);
    m.emissive.setRGB(1, 1, 1);
    m.emissiveMap = m.map;
    m.emissiveIntensity = 0.07;
    m.onBeforeCompile = (shader) => {
      shader.uniforms.glint = glint;
      shader.fragmentShader = `uniform vec3 glint;\n${shader.fragmentShader}`.replace('#include <opaque_fragment>',
        `#include <opaque_fragment>\n gl_FragColor.rgb += vec3(0.6, 0.57, 0.52) * ${(p.entry.glint || 1).toFixed(2)} * smoothstep(${p.entry.glint ? '0.9968, 0.9992' : '0.9975, 0.9995'}, dot(normalize(vNormal), glint));`);
    };
    m.customProgramCacheKey = () => `eye${p.entry.glint || 1}`;
  };
  /** Where a slap lands: the outermost point of the cheek on the clock side, kept on the head bone. */
  function cheekOf(p) {
    const mesh = p.parts.head;
    const eyes = worldPos(p.eyes[0], V()).add(worldPos(p.eyes[1], V())).multiplyScalar(0.5);
    const at = V(), best = V();
    let reach = -Infinity;
    mesh.updateWorldMatrix(true, false);
    for (let v = 0; v < mesh.geometry.attributes.position.count; v++) {
      mesh.getVertexPosition(v, at).applyMatrix4(mesh.matrixWorld);
      const below = eyes.y - at.y, back = (eyes.x - at.x) * p.fwd.x + (eyes.z - at.z) * p.fwd.z;
      if (below < 0.03 || below > 0.055 || back < -0.015 || back > 0.02 || at.x < reach) continue;
      reach = at.x;
      best.copy(at);
    }
    const turn = p.head.getWorldQuaternion(new THREE.Quaternion()).invert();
    // how the head mesh's own coordinates (bind pose) lie in the world, to draw the mark in metres
    const bone = mesh.skeleton.bones.indexOf(p.head);
    const lie = new THREE.Matrix3().setFromMatrix4(mesh.matrixWorld.clone().multiply(mesh.bindMatrixInverse)
      .multiply(p.head.matrixWorld).multiply(mesh.skeleton.boneInverses[bone]).multiply(mesh.bindMatrix));
    return {
      at: p.head.worldToLocal(best), out: V(1, 0, 0).addScaledVector(p.fwd, 0.45).normalize().applyQuaternion(turn),
      lie, turn,
    };
  }

  /**
   * The point of p's face (head mesh coordinates) under `over`, a point of the hand that hit it, looking
   * along the cheek's normal, or from `eye` for your own swing, which lands in your picture only.
   */
  function struckPoint(p, over, eye) {
    const mesh = p.parts.head, head = mesh.skeleton.bones.indexOf(p.head);
    p.head.updateWorldMatrix(true, false);
    const from = eye ?? p.cheek.out.clone().applyQuaternion(p.head.getWorldQuaternion(facing)).multiplyScalar(0.3).add(over);
    const toMesh = mesh.matrixWorld.clone().multiply(mesh.bindMatrixInverse).multiply(p.head.matrixWorld)
      .multiply(mesh.skeleton.boneInverses[head]).multiply(mesh.bindMatrix).invert();
    const o = from.applyMatrix4(toMesh), ray = new THREE.Ray(o, over.clone().applyMatrix4(toMesh).sub(o).normalize());
    const thin = (0.006 * Math.cbrt(Math.abs(toMesh.determinant()))) ** 2, position = mesh.geometry.attributes.position;
    const at = V(), hit = V();
    let first = Infinity, closest = Infinity;
    for (let i = 0; i < position.count; i++) {
      const off = ray.distanceSqToPoint(at.fromBufferAttribute(position, i)), along = at.distanceTo(o);
      if (off < thin ? along >= first : first < Infinity || off >= closest) continue;
      if (off < thin) first = along; else closest = off;
      hit.copy(at);
    }
    return first < Infinity ? ray.at(first, hit) : hit; // on the line itself, at the skin's depth
  }

  /** Lay the mark on the struck cheek at `at`, fingers as the striking hand lay (`along`, in the world now). */
  function markCheek(p, kind, at, along) {
    const { lie, out, turn } = p.cheek, U = p.soreU;
    // back to the head as it sat when the cheek was found, so the axes match `lie`
    const sat = turn.clone().invert(), now = p.head.getWorldQuaternion(new THREE.Quaternion()).invert();
    const n = out.clone().applyQuaternion(sat), s = along.clone().applyQuaternion(now).applyQuaternion(sat);
    s.addScaledVector(n, -s.dot(n)).normalize();
    const t = n.clone().cross(s);
    if (t.y < 0) t.negate(); // the thumb on top
    const back = lie.clone().transpose();
    (kind === 'punch' ? U.soreKnot : U.soreAt).value.copy(at);
    U.soreS.value.copy(s).applyMatrix3(back);
    U.soreT.value.copy(t).applyMatrix3(back);
    U.soreN.value.copy(n).applyMatrix3(back);
    U.soreAmp.value.z = 1 / Math.cbrt(Math.abs(lie.determinant())); // mesh units in a metre
  }
  const facing = new THREE.Quaternion();
  /** Builds a person for a seat, out of sight. `pause` lets frames through between the heavy solves. */
  async function seatPerson(seat, entry, gltf, pause) {
    const p = new Person(gltf, { ...SEATS[seat], rest: entry.rest, face: entry.face, reducedMotion });
    p.entry = entry;
    markArms(p.parts.arms, p.rigs);
    holes.set(p, dressPeople(p));
    under.set(p, depthFirst(p.parts.arms, holes.get(p)));
    roomLight(p);
    const skin = p.parts.head.material;
    if (entry.skin.roughness) skin.roughness = entry.skin.roughness;
    if (entry.skin.specular) skin.specularIntensity = entry.skin.specular;
    p.soreU = Object.fromEntries(['At', 'Knot', 'S', 'T', 'N', 'Amp'].map((k) => [`sore${k}`, { value: V() }]));
    p.soreU.amp = p.soreU.soreAmp;
    skinShader(p.parts.head, entry.skin, p.soreU);
    p.shells = [];
    if (entry.hair.includes('fuzz')) {
      p.parts.eyes.geometry.computeBoundingBox();
      p.shells.push(...fuzz(p.parts.head, p.parts.eyes.geometry.boundingBox.getCenter(V())));
    }
    if (entry.hair.includes('solid')) p.shells.push(solidCore(p.parts.hair));
    wetEyes(p);
    p.cheek = cheekOf(p);
    p.touch = { at: V(), out: V() };
    // solve every grip once, at rest, before the first move
    const rig = p.mover.rig;
    for (const name of Object.keys(parts)) {
      if (!/^[wb][PNBRQK]$/.test(name)) continue;
      for (const radius of [parts[name].userData.gripR, parts[name].userData.gripR + 0.009]) {
        const solved = rig.pinches.size;
        rig.pinch(radius);
        if (rig.pinches.size > solved) await pause?.();
      }
    }
    return p;
  }
  function sit(p) {
    roomLight(p); // the place may have changed while this person was being built
    scene.add(p.root);
    people.push(p);
  }
  function unseat(p) {
    p.root.removeFromParent();
    const i = people.indexOf(p);
    if (i >= 0) people.splice(i, 1);
    for (const map_ of [holes, under, glints]) map_.delete(p);
    free(p.root, scene.environment);
  }
  let near = await seatPerson('near', chosen.near, assets.near);
  let far = await seatPerson('far', chosen.far, assets.far);
  sit(near);
  sit(far);
  solveShake(near.rigs.R, far.rigs.R); // behind the loading screen, not when the first game ends

  /** Every program and mixer binding a new person needs, so their first move does not hitch. */
  function warmUp(p) {
    for (const action of Object.values(p.actions)) {
      action.play();
      for (let t = 0; t < 8; t++) p.mixer.update(0.4);
      action.stop();
    }
    p.base.reset().play();
    p.update(1 / 60, 0);
  }

  // another character for a seat: the old one stays until the new one is ready. The latest call wins
  let wantedPeople = 0;
  const seatOf = (seat) => (seat === 'near' ? near : far);
  const seated = () => ({ near: near.entry.id, far: far.entry.id });
  // a swap never snaps a hand or a man in the air: it waits for the frame where both players are still
  const stillness = [];
  const handsIdle = () => !held && !offer && !glides.length && people.every((p) => !p.mover.busy && !p.other.busy);
  async function setPeople(ids, onProgress = () => {}) {
    const call = ++wantedPeople;
    const changes = ['near', 'far'].map((seat) => ({ seat, entry: entryOf(PEOPLE, ids?.[seat], seatOf(seat).entry.id) }))
      .filter(({ seat, entry }) => entry !== seatOf(seat).entry);
    const got = changes.map(() => 0);
    const loads = await Promise.allSettled(changes.map(({ entry }, i) => new GLTFLoader().loadAsync(url(`./assets/${entry.file}${small ? '.low.glb' : '.glb'}`), (e) => {
      got[i] = e.total ? e.loaded / e.total : e.loaded / (e.loaded + 2e6);
      onProgress((0.8 * got.reduce((a, b) => a + b)) / got.length);
    })));
    const made = [];
    for (const [i, { seat, entry }] of changes.entries()) {
      const load = loads[i];
      if (load.status !== 'fulfilled') { console.warn(load.reason); continue; }
      if (call !== wantedPeople) { free(load.value.scene, scene.environment); continue; }
      try {
        const p = await seatPerson(seat, entry, load.value, () => new Promise((done) => setTimeout(done)));
        await renderer.compileAsync(p.root, camera, scene);
        p.root.traverse((o) => { for (const m of [o.material].flat().filter(Boolean)) for (const v of Object.values(m)) if (v?.isTexture && v.image) renderer.initTexture(v); });
        made.push({ seat, p });
        onProgress(0.8 + (0.2 * made.length) / changes.length);
      } catch (error) {
        console.warn(error);
      }
    }
    if (call !== wantedPeople) {
      for (const { p } of made) unseat(p);
      return seated();
    }
    if (made.length) {
      const alive = setInterval(() => onProgress(0.99), 1000); // or a long wait reads as a stalled download
      if (!handsIdle()) await new Promise((done) => stillness.push(done));
      clearInterval(alive);
      if (call !== wantedPeople) {
        for (const { p } of made) unseat(p);
        return seated();
      }
      settle();
      for (const { seat, p } of made) {
        unseat(seatOf(seat));
        sit(p);
        if (seat === 'near') near = p;
        else far = p;
        warmUp(p);
        p.sprawl(p !== viewer());
        for (const h of [p.mover, p.other]) {
          h.wrist.copy(h.restWrist);
          h.quat.copy(h.restQuat);
          h.pose.forEach((q, j) => q.copy(h.rig.rest[j]));
        }
      }
      solveShake(near.rigs.R, far.rigs.R);
      renderer.shadowMap.needsUpdate = true;
    }
    onProgress(1);
    return seated();
  }

  // ---- pieces
  const piecesGroup = new THREE.Group();
  scene.add(piecesGroup);
  let men = [];
  const map = new Map(); // square -> man
  let nearColor = 'w';
  let twoPlayers = false;
  const humans = new Set(); // colours moved by someone at this device
  let lastSelected = null;
  const decals = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: radial([[0, 'rgba(0,0,0,0.9)'], [0.55, 'rgba(0,0,0,0.8)'], [0.72, 'rgba(0,0,0,0.36)'], [1, 'rgba(0,0,0,0)']]), transparent: true, depthWrite: false }),
    64,
  );
  decals.frustumCulled = false;
  decals.renderOrder = 1;
  scene.add(decals);

  const squareAt = (sq, out = V()) => {
    const s = nearColor === 'w' ? 1 : -1;
    return out.set(s * (sq.charCodeAt(0) - 97 - 3.5) * SQ, TOP, s * (3.5 - (Number(sq[1]) - 1)) * SQ);
  };
  const sideOf = (color) => (color === nearColor ? 1 : -1);
  const personOf = (color) => (color === nearColor ? near : far);

  function makeMan(type, color) {
    const template = parts[color + type.toUpperCase()];
    const mesh = template.clone();
    const { h, gripY, gripR, baseR } = template.userData;
    // turned pieces get a random yaw and tone; knights face the other army, a little unevenly
    const knight = type === 'n';
    const yaw = (sideOf(color) > 0 ? 0 : Math.PI) + (knight || type === 'k' ? (Math.random() - 0.5) * 0.14 : Math.random() * Math.PI * 2); // a king's cross stands square
    mesh.material = mesh.material.clone();
    mesh.material.color.setRGB(1, 0.985 + Math.random() * 0.03, 0.97 + Math.random() * 0.06).multiplyScalar(0.93 + Math.random() * 0.11);
    polish(mesh.material, color);
    piecesGroup.add(mesh);
    const man = {
      type, color, mesh, twin: mirrorOf(mesh, 0.24), h, gripY, gripR, baseR, yaw, pos: V(), home: V(), tilt: V(),
      held: null, hidden: false, square: null, slot: null, owner: null, spare: false,
      jx: (Math.random() - 0.5) * 0.0022, jz: (Math.random() - 0.5) * 0.0022,
    };
    men.push(man);
    return man;
  }
  const removeMan = (man) => {
    piecesGroup.remove(man.mesh);
    man.mesh.material.dispose();
    mirrored.remove(man.twin);
    man.twin.material.dispose();
    men.splice(men.indexOf(man), 1);
  };
  /** A man stands a little off the middle of its square, as hands leave it. */
  const onSquare = (man, sq, out = man.home) => {
    squareAt(sq, out);
    out.x += man.jx;
    out.z += man.jz;
    return out;
  };

  // ---- the table beside the board: taken men, spare queens, pawns put by after promotion
  const hash = (n) => (Math.sin(n * 91.7) * 43758.5453) % 1;
  const taken = { w: 0, b: 0 }; // captures made so far: a man's slot is its place in that list
  /** Slot i of the rows kept by `taker`, on the side away from the clock, from their end outward. */
  function rowSpot(taker, i, out = V()) {
    const s = sideOf(taker);
    const row = Math.floor(i / 5);
    return out.set(
      -(0.305 + row * 0.042) + hash(i + 1 + s * 40) * 0.0012,
      TABLE,
      s * (0.215 - (i % 5) * 0.044) + hash(i + 7 + s * 80) * 0.0012,
    );
  }
  function toRow(man, taker) {
    man.slot = { by: taker, i: taken[taker]++ };
    man.square = null;
    return rowSpot(taker, man.slot.i, man.home);
  }
  const spareSpot = (color, out = V()) => out.set(0.44, TABLE, sideOf(color) * 0.33);
  // a promoted pawn joins its own colour's taken men, filling that block from the other end:
  // an army never has more than fifteen men off the board, so the two never meet
  function asideSpot(color) {
    const n = men.filter((m) => m.aside && m.color === color).length;
    return rowSpot(other(color), 15 - n);
  }

  /** Stands the men as `board` and `captured` say, reusing those of `old`; the rest of `old` leaves the table. */
  function layOut(board, captured, old, hop) {
    map.clear();
    const take = (type, color, spare) => {
      const i = old.findIndex((m) => m.color === color && m.type === type && m.spare === spare);
      return i < 0 ? makeMan(type, color) : old.splice(i, 1)[0];
    };
    const settleMan = (man) => {
      man.slot = man.owner = man.held = null;
      man.hidden = man.aside = false;
      man.tilt.set(0, 0, 0);
      // a man already on its square must not hop: nobody is touching it
      if (hop && man.pos.distanceToSquared(man.home) > 1e-7) glide(man, 420 + Math.random() * 380, 0.09);
      else man.pos.copy(man.home);
    };
    const table = arrange(board, captured);
    // a man already standing where one is wanted stays that man
    const kept = new Map();
    for (const { square: sq, type, color } of board) {
      const i = old.findIndex((m) => m.square === sq && m.type === type && m.color === color);
      if (i >= 0) kept.set(sq, old.splice(i, 1)[0]);
    }
    for (const { square: sq, type, color } of board) {
      const man = kept.get(sq) ?? take(type, color, false);
      man.square = sq;
      onSquare(man, sq);
      map.set(sq, man);
      settleMan(man);
    }
    for (const taker of ['w', 'b']) {
      taken[taker] = table.rows[taker].length;
      table.rows[taker].forEach((type, i) => {
        if (!type) return;
        const man = take(type, other(taker), false);
        man.square = null;
        rowSpot(taker, i, man.home);
        settleMan(man);
        man.slot = { by: taker, i };
      });
    }
    for (const color of ['w', 'b']) {
      if (table.spare[color]) {
        const man = take('q', color, true);
        man.spare = true;
        man.square = null;
        spareSpot(color, man.home);
        settleMan(man);
      }
      for (let i = 0; i < table.aside[color]; i++) {
        const man = take('p', color, false);
        man.square = null;
        man.home.copy(asideSpot(color));
        settleMan(man);
        man.aside = true;
      }
    }
    for (const m of old) removeMan(m);
  }

  let lookingBack = false;
  /** A position being looked at, or the live one again: only the men move. Camera, seat and people stay. */
  function show(board, captured, past) {
    lookingBack = past;
    for (const p of people) {
      stopStrike(p);
      endRub(p);
      p.sore = null;
      if (men.some((m) => m.owner === p.mover)) abortHand(p.mover, 1); // a man in the air is put down first
    }
    held = null;
    glides = [];
    endOffer();
    layOut(board, captured, [...men], false);
    syncMarks();
  }

  function reset({ board, human = 'w', captured }) {
    lookingBack = false;
    const rematch = men.length > 0 && board.length === 32 && !captured?.w?.length && !captured?.b?.length
      && (human || 'w') === nearColor && board.every((p) => p.square[1] === '1' || p.square[1] === '2' || p.square[1] === '7' || p.square[1] === '8');
    const greeting = people.map((p) => p.hands.R).filter((h) => h.queue[0]?.shake);
    settle();
    nearColor = human || 'w';
    twoPlayers = !human;
    const old = rematch ? men.filter((m) => !m.extra) : [];
    for (const m of [...men]) if (!old.includes(m)) removeMan(m);
    layOut(board, captured, old, rematch);
    for (const p of people) {
      p.mood.lean = p.mood.head = 0;
      p.lookAt.set(0, TOP, 0);
      for (const h of [p.mover, p.other]) {
        h.queue.length = 0;
        h.follow = null;
        if (rematch && greeting.includes(h)) { // a handshake cut short: straight home, still solid
          h.push({ dur: 350, solid: true, shake: true, hand: (u, hand, from) => hand.toward(u, from, { ...hand.home(), arc: 0.06 }) });
        }
        if (!rematch) {
          h.wrist.copy(h.restWrist);
          h.quat.copy(h.restQuat);
        }
      }
    }
    for (const p of people) {
      p.lunge = p.brace = 0;
      p.hurt = p.greet = p.annoy = p.sore = null;
    }
    kings.length = 0;
    held = lastSelected = null;
    pressPending = null;
    agreed = false;
    humans.clear();
    idle.reset();
    viewSide = sideOf(nearColor);
    seatT = 1;
    cam.reset();
    syncMarks();
  }

  function sync(board, captured) {
    const want = new Map(board.map((p) => [p.square, p]));
    const same = want.size === map.size && [...want].every(([sq, p]) => map.get(sq)?.type === p.type && map.get(sq)?.color === p.color);
    settle();
    if (!same) return reset({ board, captured, human: twoPlayers ? null : nearColor });
    for (const man of men) {
      man.pos.copy(man.home);
      man.tilt.set(0, 0, 0);
      man.hidden = false;
    }
    glides.length = 0;
  }

  // ---- motion that belongs to no hand
  let glides = [];
  function glide(man, ms, arc = 0.03) {
    glides = glides.filter((g) => g.man !== man);
    man.held = null;
    glides.push({ man, from: man.pos.clone(), t: 0, ms, arc });
  }
  const ungilde = (man) => { glides = glides.filter((g) => g.man !== man); };

  /** Drop a hand's queued motion (sounds still happen) and bring its men home quickly. */
  function abortHand(hand, ms = 90, keep = null) {
    if (hand === hand.person.mover) endRub(hand.person);
    hand.abort();
    hand.follow = null;
    opposite(hand.person).brace = 0; // a slap cut short: nobody stays leaning in for it
    for (const m of men) {
      if (m.owner !== hand || m === keep) continue;
      m.owner = null;
      m.held = null;
      m.hidden = false;
      if (m.pos.distanceToSquared(m.home) > 1e-7) glide(m, ms, 0.02);
    }
  }

  let timers = [];
  const after = (ms, fn) => timers.push({ ms, fn });
  const kings = [];

  /** The direction with the most room for a king to fall into. */
  function clearSide(king) {
    let best = V(), room = -1;
    for (let i = 0; i < 16; i++) {
      const dir = V(Math.cos((i * Math.PI) / 8), 0, Math.sin((i * Math.PI) / 8));
      let least = 1;
      for (const m of men) {
        if (m === king || m.hidden) continue;
        const dx = m.pos.x - king.pos.x, dz = m.pos.z - king.pos.z;
        const along = clamp(dx * dir.x + dz * dir.z, king.baseR, king.h);
        least = Math.min(least, Math.hypot(dx - dir.x * along, dz - dir.z * along) - m.baseR);
      }
      if (least > room) { room = least; best = dir; }
    }
    return best;
  }

  /** Finish everything now. */
  function settle() {
    for (const p of people) {
      p.sore = null;
      p.unpressed = false;
      abortHand(p.mover, 1);
      p.other.abort();
    }
    held = null;
    offer = null;
    for (const t of timers.splice(0)) t.fn(true);
    for (const g of glides.splice(0)) g.man.pos.copy(g.man.home);
  }

  // ---- contacts and events
  const view = { onContact: () => {} };
  const buttonAt = (side) => V(clockGroup.position.x + 0.405, TABLE + 0.077, clockGroup.position.z + side * 0.058);
  function contact(kind, man) {
    const p = man?.pos || buttonAt(1);
    const s = nearColor === 'w' ? 1 : -1; // reported as seen from the white seat, for the sound panner
    view.onContact({ kind, piece: man?.type, position: { x: s * p.x, y: p.y, z: s * p.z } });
  }
  let pressPending = null;

  function play(event, { fast = false } = {}) {
    const speed = reducedMotion ? 0.2 : fast ? 0.6 : 1;
    return new Promise((resolve) => {
      if (event.type === 'move') return moveEvent(event, speed, resolve);
      if (event.type === 'press') return pressEvent(event, speed, resolve);
      if (event.type === 'over') overEvent(event.result);
      if (event.type === 'low') view.lowTime(event.side, true);
      return resolve();
    });
  }

  function moveEvent(event, speed, resolve) {
    const { from, to, captured, victimSquare, promotion, rook } = event.move;
    const person = personOf(event.side);
    const hand = person.mover;
    const man = map.get(from);
    person.unpressed = true;
    if (!man) return resolve();
    const quick = held?.man === man || lastSelected === man;
    held = null;
    lastSelected = null;
    ungilde(man);
    stopStrike(opposite(person));
    endOffer(); // any move answers it, or takes it back
    abortHand(hand, 90, man);
    if (!quick) man.pos.copy(man.home);

    const victim = captured ? map.get(victimSquare || to) : null;
    map.delete(from);
    if (victim) map.delete(victimSquare || to);
    map.set(to, man);
    man.square = to;
    man.owner = hand;
    const target = onSquare(man, to).clone();
    const o = { man, to: target, speed, victim, lift: man.type === 'n' || captured ? 0.11 : 0.028 };
    if (victim) {
      ungilde(victim);
      victim.owner = hand;
      o.victimSlot = toRow(victim, event.side).clone();
    }
    if (rook) {
      const r = map.get(rook.from);
      map.delete(rook.from);
      map.set(rook.to, r);
      r.square = rook.to;
      r.owner = hand;
      o.rook = { man: r, to: onSquare(r, rook.to).clone(), lift: 0.11 };
    }
    if (promotion) {
      // a taken piece of that kind first, then the spare queen, then one from beside the table
      let piece = men.filter((m) => m.slot && m.color === man.color && m.type === promotion && m !== victim)
        .sort((a, b) => a.slot.i - b.slot.i)[0]
        || men.find((m) => m.spare && m.color === man.color && m.type === promotion);
      if (!piece) {
        piece = makeMan(promotion, man.color);
        piece.extra = true;
        piece.pos.set(0.5, TABLE, sideOf(man.color) * 0.36);
        piece.hidden = true;
      }
      const spareAt = piece.hidden ? piece.pos.clone() : piece.home.clone();
      if (!piece.hidden) piece.pos.copy(spareAt);
      ungilde(piece);
      piece.slot = null;
      piece.spare = false;
      piece.square = to;
      piece.owner = hand;
      map.set(to, piece);
      onSquare(piece, to);
      man.square = null;
      man.home.copy(asideSpot(man.color));
      man.aside = true;
      o.promo = { man: piece, spareAt, slot: man.home.clone() };
      o.to = piece.home.clone();
    }
    // the move sounds, and reacts, when the man that stays on the square touches down
    const voice = o.promo ? o.promo.man : man;
    o.contact = (kind, m) => {
      contact(kind, m);
      if (m === voice) {
        resolve();
        idle.moved(m, event);
      }
    };
    if (!quick) return playMove(hand, o);
    if (!o.promo) return playQuick(hand, o);
    playOwnPromotion(hand, o);
  }

  function pressEvent(event, speed, resolve) {
    const hand = personOf(event.side).mover;
    const quick = humans.has(event.side);
    abortHand(hand, 90);
    held = null;
    pressPending = event.side;
    playPress(hand, buttonAt(sideOf(event.side)), () => {
      pressPending = null;
      hand.person.unpressed = false;
      contact('press');
      idle.pressed(event.side);
      resolve();
    }, quick ? 1 : speed, quick);
    if (offer?.hand === hand) holdOut(offer.person); // the clock is pressed, the offer still stands
  }

  function overEvent(result) {
    const loser = result.winner ? other(result.winner) : null;
    let delay = 500;
    if (result.reason === 'checkmate' && loser) {
      delay = 2600;
      after(900, (now) => {
        const king = men.find((m) => m.type === 'k' && m.color === loser && m.square);
        if (!king) return;
        kings.push({ man: king, t: now ? 1 : 0, hit: false, dir: clearSide(king) });
        personOf(loser).mood.lean = -4;
        personOf(loser).mood.head = 0.22;
      });
    }
    idle.over();
    for (const p of people) stopStrike(p);
    endOffer();
    if (reducedMotion || agreed) return; // agreed: they are shaking hands on it already
    // every finished game ends with a handshake, right hands: the one who resigned offers first,
    // after a mate or a flag the winner does, after a draw both together
    const first = result.reason === 'resign' ? loser : result.winner;
    after(delay + 200, (now) => {
      if (now) return;
      const clasp = solveShake(near.rigs.R, far.rigs.R);
      [near, far].forEach((p, i) => {
        p.endGesture();
        endRub(p); // the handshake would queue behind it, and one person would shake empty air
        if (p.sore) p.sore.rubbed = true;
        // in your own eyes your back stays where it is, since your head is the camera
        playHandshake(p.hands.R, clasp[i], first && p !== personOf(first) ? 250 : 0, mode === 'fpp' && p === viewer() ? 0.1 : p === near ? 0.5 : 0.9);
        p.greet = { t: 0, face: (out) => worldPos(opposite(p).head, out) };
        p.mood.head = 0;
      });
      idle.hold(4);
    });
  }

  // ---- a draw offered: the hand goes out and waits. Nothing here holds the game up
  let offer = null; // { person, hand }
  let agreed = false; // the handshake of the agreement has been given, so the game's end adds none
  const sideOfPerson = (p) => (p === near ? nearColor : other(nearColor));
  const claspOf = (p) => solveShake(near.rigs.R, far.rigs.R)[p === near ? 0 : 1];
  // in your own eyes your back stays where it is, since your head is the camera
  const leanFor = (p, lean) => (mode === 'fpp' && p === viewer() ? 0.1 : lean);
  // above the men, short of the middle and out to the offerer's own right, so the board stays readable
  // your own hand is held lower and further out, past the board's edge as your eyes see it
  const offerAt = (p) => {
    const [x, y, z] = mode === 'fpp' && p === viewer() ? [0.3, 0.91, 0.18] : [0.21, 0.95, 0.14];
    return V(-x * p.fwd.z, y, -z * p.fwd.z);
  };
  const holdOut = (p) => playOffer(p.hands.R, claspOf(p), offerAt(p), leanFor(p, 0.4));

  function offerHand(side) {
    const p = personOf(side);
    offer = { person: p, hand: p.hands.R };
    holdOut(p);
  }

  /** The offer is over: that hand goes home, unless something else takes it first. */
  function endOffer() {
    if (!offer) return;
    offer.hand.abort();
    playHome(offer.hand);
    offer = null;
  }

  /** Returns the ms until a swat lands (for a voice that leads it), else 0. */
  function answerHand(how, { swat = true } = {}) {
    if (how === 'accept') return shakeOn(offer?.person), 0;
    if (how !== 'decline' || !offer) return endOffer(), 0;
    const { person, hand } = offer;
    const by = opposite(person);
    offer = null;
    const theirs = by.hands[by.right.x * hand.wrist.x > 0 ? 'R' : 'L']; // their hand on that side of the board
    if (!swat || reducedMotion || person.entry.photo || by.entry.photo || kings.length || theirs.follow || theirs.queue.length) {
      by.annoy = { t: 0, shake: true };
      hand.abort();
      playHome(hand);
      return 0;
    }
    // answered at once, the swat waits for the hand it is meant for to arrive
    const left = hand.queue.reduce((ms, s) => ms + (Number.isFinite(s.dur) ? s.dur - (s.t || 0) : 0), 0);
    const point = offerAt(person).addScaledVector(claspOf(person).dir, 0.075); // the middle of the offered hand
    const home = () => { hand.abort(); playHome(hand); };
    by.annoy = { t: -0.29 - Math.max(0, left - 200) / 1000 }; // eyes on the offerer from the start, the face on contact
    playSwat(theirs, point, () => {
      by.annoy = { t: 0 };
      const s = nearColor === 'w' ? 1 : -1;
      view.onContact({ kind: 'swat', side: sideOfPerson(by), position: { x: s * point.x, y: point.y, z: s * point.z } });
      hand.abort();
      playPushed(hand);
    }, home, leanFor(by, 0.45), Math.max(0, left - 200));
    return 290 + Math.max(0, left - 200);
  }

  /** Accepted: both take hands from wherever they are, and the game's end does not repeat it. */
  function shakeOn(offerer) {
    offer = null;
    if (reducedMotion) { for (const p of people) { p.hands.R.abort(); playHome(p.hands.R); } return; }
    agreed = true;
    const clasp = solveShake(near.rigs.R, far.rigs.R);
    [near, far].forEach((p, i) => {
      if (held?.hand === p.hands.R) held = null;
      abortHand(p.hands.R);
      p.endGesture();
      playHandshake(p.hands.R, clasp[i], 0, leanFor(p, p === near ? 0.5 : 0.9), p === offerer ? 0 : 0.13);
      p.greet = { t: 0, face: (out) => worldPos(opposite(p).head, out) };
      p.mood.head = 0;
    });
    idle.hold(4);
  }

  // ---- play-fighting: a slap across the table. Nothing here touches the game
  const opposite = (p) => (p === near ? far : near);
  const viewer = () => (viewSide > 0 ? near : far);
  let pointers = 0;
  const pointerDown = () => { pointers++; };
  const pointerUp = () => { pointers = 0; };
  canvas.addEventListener('pointerdown', pointerDown);
  for (const type of ['pointerup', 'pointercancel', 'blur']) addEventListener(type, pointerUp);

  /** The strike is over, landed or not: out of the way within `ms`. */
  function stopStrike(p, ms = 150) {
    const seg = p.mover.queue[0];
    if (!seg?.strike || seg.home) return; // already on its way home
    p.mover.abort();
    retreat(p.mover, ms);
    opposite(p).brace = 0;
  }

  function antic(side, kind) {
    const p = personOf(side), to = opposite(p);
    if ((kind !== 'slap' && kind !== 'punch') || p.entry.photo || to.entry.photo) return false;
    if (offer || kings.length || pressPending === side || held?.hand.person === p || seatT < 1) return false;
    if ((p.mover.busy && !p.mover.queue[0]?.rub) || p.other.busy || to.mover.queue[0]?.strike) return false;
    endRub(p);
    endRub(to); // the other hand is on its way to that cheek
    p.endGesture(0.2); // a bowed thinking pose plus the lean of a swing puts the head in the pieces
    to.endGesture(0.2);
    p.mover.hover = null;
    // the viewer's face is the camera: the palm stops short of the eye, to one side, so it is a flash
    const first = mode === 'fpp' && to === viewer() && cam.look.top < 0.5;
    const own = mode === 'fpp' && p === viewer() && cam.look.top < 0.5;
    const eye = V(), shoulder = V();
    const point = V(), normal = V(), fingers = V(), x = V(), y = V(), z = V();
    const target = () => {
      if (first) {
        camera.updateMatrixWorld();
        camera.matrixWorld.extractBasis(x, y, z);
        const clock = x.x > 0 ? 1 : -1; // which side of the screen the swinging hand comes from
        // your eye is out of reach: the hand comes to a spot in your picture, as near you as the arm goes
        camera.getWorldPosition(eye);
        const ray = point.set(...(kind === 'punch' ? [0.14 * clock, 0.04] : [0.34 * clock, 0.12]), 0.5).unproject(camera).sub(eye).normalize().clone();
        // the open palm comes at you, fingers up
        normal.copy(z).negate().addScaledVector(x, 0.35 * clock).normalize();
        fingers.copy(y).addScaledVector(z, 0.35).addScaledVector(x, -0.45 * clock);
        // on that line of sight, the nearest point the leant-in arm gets to with the elbow still a little bent
        const span = (p.mover.rig.a + p.mover.rig.b) * 0.92 + 0.04, to = V().copy(p.mover.shoulder ?? eye).sub(eye), along = to.dot(ray);
        const short = Math.sqrt(Math.max(0, span * span - to.lengthSq() + along * along));
        point.copy(eye).addScaledVector(ray, clamp(along - short, 0.3, 1.2));
      } else {
        to.head.updateWorldMatrix(true, false);
        point.copy(to.cheek.at).applyMatrix4(to.head.matrixWorld);
        normal.copy(to.cheek.out).applyQuaternion(to.head.getWorldQuaternion(facing));
        // the palm's skin on the skin (a longer arm has a larger hand), a little toward the ear and low
        // enough that no finger reaches an eye; the fingers lie back toward the ear
        const hand = p.mover.rig;
        point.addScaledVector(normal, 0.022 + Math.max(0, hand.a + hand.b - 0.49) * 0.08).addScaledVector(to.fwd, kind === 'punch' ? -0.056 : -0.022);
        point.y += kind === 'punch' ? 0.012 : 0.008; // a fist is compact: high on the cheek, clear of the mouth
        fingers.copy(p.fwd).setY(own ? 1.0 : 0.14);
        if (!own) fingers.applyQuaternion(facing.multiply(to.cheek.turn)); // level with a face that is bowed or tilted
        if (own) {
          // your eyes cannot judge depth across the table: the palm covers the cheek along your line
          // of sight, where your arm ends comfortably, so the back stays put and nothing stretches
          camera.getWorldPosition(eye);
          shoulder.copy(p.mover.shoulder ?? eye);
          // your fist is aimed at the skin you see, a little in from the edge of the face, not a palm's depth proud of it
          if (kind === 'punch') point.copy(to.cheek.at).applyMatrix4(to.head.matrixWorld).addScaledVector(to.fwd, 0.015);
          else point.addScaledVector(to.fwd, -0.026).y -= 0.036; // your open hand is only seen: it keeps its own line
          if (kind !== 'punch') point.y -= 0.01; // your open hand ends this near your eye: aimed low, its finger tips stay in the picture
          const reach = (hand.a + hand.b) * 0.9 + 0.07, far = point.clone(); // short of straight: the elbow hangs
          let lo = 0, hi = 1;
          for (let i = 0; i < 8; i++) {
            const mid = (lo + hi) / 2;
            if (point.lerpVectors(eye, far, mid).distanceTo(shoulder) > reach) hi = mid; else lo = mid;
          }
          point.lerpVectors(eye, far, lo);
        }
      }
      return { point, normal, fingers };
    };
    // your own swing is drawn in your picture, so wind-up and follow-through read at any window shape
    const screen = own ? (nx, ny, far) => {
      camera.updateMatrixWorld();
      const from = camera.getWorldPosition(V()), sign = camera.matrixWorld.elements[0] * p.right.x * (p.mover.S === 'R' ? 1 : -1) > 0 ? 1 : -1;
      return V(nx * sign, ny, 0.5).unproject(camera).sub(from).setLength(far).add(from);
    } : null;
    // two women are the shortest reach across the table: both come further in, or the hand stops 18 cm short
    const short = !first && !own && p.entry.voice === 'f' && to.entry.voice === 'f';
    playSlap(p.mover, target, () => landed(p, to, side, kind, own), { short: reducedMotion, lunge: own ? 0 : short ? 1.2 : 1, screen, punch: kind === 'punch' });
    // leans in to meet it, seated; not for your own swing, which only has to cover the cheek in your picture
    if (!reducedMotion && !first && !own) to.brace = short ? 2 : 0.85;
    return true;
  }

  function landed(p, to, side, kind, own) {
    const at = to.head.getWorldPosition(V());
    const s = nearColor === 'w' ? 1 : -1;
    view.onContact({ kind, side, position: { x: s * at.x, y: at.y, z: s * at.z } });
    to.hurt = { t: 0 };
    to.brace = 0;
    endRub(to);
    // where the blow has put the hand, read at the instant of contact: by the time it is drawn it has moved on
    const { rig, wrist, gave, quat } = p.mover, q = new THREE.Quaternion().copy(gave ?? facing.identity()).multiply(quat);
    let over = rig.knuckle.clone().applyQuaternion(q).add(wrist), along = rig.fLocal.clone().applyQuaternion(q);
    to.head.updateWorldMatrix(true, false);
    if (own) { // your hand is drawn well short of the face: the print lies level on the cheek it covers, as a hand does from the side
      if (kind === 'slap') over = to.cheek.at.clone().applyMatrix4(to.head.matrixWorld).addScaledVector(to.fwd, 0.012);
      along = to.fwd.clone().negate().setY(0.14).applyQuaternion(to.head.getWorldQuaternion(facing).multiply(to.cheek.turn));
    }
    markCheek(to, kind, struckPoint(to, over, own ? camera.getWorldPosition(V()) : null), along);
    to.sting(kind);
    if (kind === 'punch') to.soreU.soreAmp.value.x = 0; // the print goes under the fist, not a frame later
    // the one time the camera moves for something others do: not on your own move, not from above,
    // not while a pointer is down
    const mine = viewSide > 0 ? nearColor : other(nearColor);
    if (mode === 'fpp' && to === viewer() && toMove !== mine && !reducedMotion && cam.look.topTo === 0 && cam.look.top < 0.01 && !pointers && !cam.frozen()) cam.nudge();
  }

  // ---- the sore cheek
  /** The game wants that hand: off the cheek, and no second rub. */
  function endRub(p) {
    if (!p.mover.queue[0]?.rub) return;
    p.mover.queue.length = 0;
    if (p.sore) p.sore.hold = Math.min(p.sore.hold, Math.max(STING[p.sore.kind], p.sore.t + 0.3));
  }

  // where the skin is now; read before the frame's poses, while the head still stands as it was last seen
  function touch(p, own) {
    if (own) { // your own cheek is out of sight: the hand only comes as far as the edge of your picture
      camera.updateMatrixWorld();
      const eye = camera.getWorldPosition(V()), side = camera.matrixWorld.elements[0] > 0 ? 1 : -1;
      p.touch.at.set(0.95 * side, -0.55, 0.5).unproject(camera).sub(eye).setLength(0.3).add(eye);
      camera.getWorldDirection(p.touch.out);
      return;
    }
    p.head.updateWorldMatrix(true, false);
    p.touch.at.copy(p.cheek.at).applyMatrix4(p.head.matrixWorld);
    p.touch.out.copy(p.cheek.out).applyQuaternion(p.head.getWorldQuaternion(facing));
  }

  /** Each frame: show the marks, and once their hand is free let the struck one rub the cheek. */
  function soreness() {
    for (const p of people) {
      const now = p.marks();
      p.soreU.soreAmp.value.x = now.slap;
      p.soreU.soreAmp.value.y = now.punch;
      const s = p.sore, color = p === near ? nearColor : other(nearColor);
      const first = mode === 'fpp' && p === viewer() && cam.look.top < 0.5; // your own hand, in your own eyes
      if (s) touch(p, first);
      if (!s || s.rubbed || reducedMotion || offer || agreed || kings.length || seatT < 1) continue;
      const thinking = toMove === color;
      if (s.t < (thinking ? STING.thinking : STING.waiting) || s.t > Math.min(STING.latest, s.hold)) continue; // a fading mark stays fading
      // a move is made and pressed first; on your own turn your hand stays out of your way
      // (a phone held upright has no edge to spare: your own hand would cross the board)
      if (p.unpressed || pressPending === color || (first && (thinking || portrait())) || p.mover.busy || p.other.busy || held?.hand.person === p) continue;
      s.rubbed = true;
      const contact = first ? 0.5 : Math.min(STING.rub, STING.end - STING.up - s.t);
      s.hold = Math.max(s.hold, s.t + STING.up + contact);
      p.mover.hover = null;
      p.endGesture(0.3);
      playRub(p.mover, () => p.touch, contact);
    }
  }

  // ---- the hand that follows the pointer
  let held = null;

  function release(ms = 110) {
    if (!held) return;
    const { man, hand } = held;
    held = null;
    hand.follow = null;
    man.owner = null;
    if (man.pos.distanceToSquared(man.home) > 1e-7) glide(man, ms, 0.015);
    goHome(hand);
  }

  function select(sq) {
    if (!sq) return release();
    if (held?.man.square === sq) return;
    release();
    const man = map.get(sq);
    if (!man) return;
    const hand = personOf(man.color).mover;
    ungilde(man);
    stopStrike(opposite(hand.person));
    if (offer?.hand === hand) offer = null; // straight from the offer to the man
    abortHand(hand, 90, man);
    humans.add(man.color);
    lastSelected = man;
    cam.calm();
    const near = hand.hover === man && hand.wrist.distanceTo(hand.grip(V(man.pos.x, man.pos.y + man.gripY + 0.035, man.pos.z), man.gripR).wrist) < 0.05;
    hand.hover = null;
    man.owner = hand;
    held = {
      man, hand, mode: 'sel', t: 0, reach: near ? 32 : 62, rt: 0, grip: V(), goal: man.pos.clone(), back: V(),
      from: { wrist: hand.wrist.clone(), quat: hand.quat.clone(), pose: hand.pose.map((q) => q.clone()) },
    };
    const d = held;
    hand.follow = (dt) => {
      d.t += dt * 1000;
      if (d.mode === 'drag') man.pos.copy(d.goal);
      else {
        const lift = 0.012 * smooth(d.reach, d.reach + 70, d.t);
        if (d.mode === 'back') {
          d.rt = Math.min(1, d.rt + dt / 0.15);
          man.pos.lerpVectors(d.back, man.home, minJerk(d.rt));
          man.pos.y = Math.max(man.pos.y, man.home.y + lift);
          if (d.rt >= 1) d.mode = 'sel';
        } else man.pos.set(man.home.x, man.home.y + lift, man.home.z);
      }
      if (d.t < d.reach) {
        const u = d.t / d.reach;
        d.grip.set(man.pos.x, man.pos.y + man.gripY, man.pos.z);
        const g = hand.grip(d.grip, man.gripR, u < 0.55 ? 0.009 : 0);
        g.arc = 0.035;
        hand.toward(u, d.from, g);
      } else hand.lock(man);
    };
  }

  function hover(sq) {
    const man = sq && !held ? map.get(sq) : null;
    for (const p of people) p.mover.hover = man && personOf(man.color) === p && !p.mover.busy ? man : null;
    if (man) cam.calm();
  }

  let touching = false;
  let toMove = null; // whose clock runs
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const hitPoint = V();
  const box = new THREE.Box3();
  function castRay(clientX, clientY) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    camera.updateMatrixWorld();
    ray.setFromCamera(ndc, camera);
  }
  const onPlane = (y) => {
    const t = (y - ray.ray.origin.y) / ray.ray.direction.y;
    return t > 0 ? ray.ray.at(t, hitPoint) : null;
  };

  function drag(sq, clientX, clientY) {
    if (held?.man.square !== sq) select(sq);
    if (!held) return;
    castRay(clientX, clientY);
    if (!onPlane(TOP)) return;
    held.mode = 'drag';
    // the man's footprint is exactly under the pointer; a finger gets it lifted clear
    held.goal.set(clamp(hitPoint.x, -0.29, 0.29), TOP + (touching ? 0.085 : 0.02), clamp(hitPoint.z, -0.29, 0.29));
    held.man.pos.copy(held.goal);
  }

  /** Illegal or cancelled drop: back to its square in 150 ms, still in the fingers if still selected. */
  function drop() {
    if (!held || held.mode !== 'drag') return;
    if (marks.selected === held.man.square) {
      held.mode = 'back';
      held.rt = 0;
      held.back.copy(held.man.pos);
    } else release(150);
  }

  // ---- idle life
  const idle = (() => {
    let think = null, thinkFor = 0, nextGesture = 0, glanceIn = 3, lookFor = 0, holdFor = 0;
    let watching = null, watchFor = 0;
    const low = {};
    const eye = V(), dart = V();
    let dartIn = 0;
    return {
      reset() { think = null; watching = null; holdFor = 0; low.w = low.b = false; },
      hold(s) { holdFor = s; },
      over() { cam.glanceAt(() => worldPos(far.head, eye), 1.4); },
      thinking(color, on) {
        if (on) { think = color; thinkFor = 0; nextGesture = 4; }
        else if (think === color) { think = null; personOf(color).endGesture(); }
      },
      low(color, on) { low[color] = on; },
      moved(man, event) {
        watching = man;
        watchFor = 1.6;
        if (event.check && !event.mate) {
          const p = personOf(other(event.side));
          p.mood.lean = -7;
          after(1800, () => { p.mood.lean = 0; });
        }
      },
      pressed(color) {
        personOf(color).endGesture();
      },
      update(dt) {
        holdFor -= dt;
        watchFor -= dt;
        dartIn -= dt;
        if (dartIn <= 0) { // the small jumps a living eye never stops making
          dartIn = 0.25 + Math.random() * 0.7;
          dart.set((Math.random() - 0.5) * 0.02, (Math.random() - 0.5) * 0.012, (Math.random() - 0.5) * 0.02);
        }
        if (holdFor > 0) return;
        for (const p of people) {
          const color = p === near ? nearColor : other(nearColor);
          if (p.mood.head === 0 && p.mood.lean >= 0) p.mood.lean = low[color] ? 9 : think === color && thinkFor > 2 ? 4 : 0;
          const opponent = p === (viewSide > 0 ? far : near);
          const rubbing = (q) => q.mover.queue[0]?.rub;
          const busy = people.find((q) => q !== p && (q.mover.queue.length || q.mover.follow) && !rubbing(q)) || (p.mover.queue.length && !rubbing(p) ? p : null);
          const foe = opposite(p);
          if (held) p.lookAt.copy(held.man.pos);
          // whoever swings and whoever is swung at keep their eyes on each other, as does the offended
          else if (p.mover.queue[0]?.strike || foe.mover.queue[0]?.strike || p.hurt?.t > 0.22 || p.annoy || foe.annoy || rubbing(p)) worldPos(foe.head, p.lookAt);
          else if (busy) p.lookAt.copy(busy.mover.wrist).setY(TOP);
          else if (p.sore && p.sore.t % 2.6 < 1.6) worldPos(foe.head, p.lookAt); // glances away, glares back
          else if (watching && watchFor > 0) p.lookAt.copy(watching.pos).setY(TOP);
          else if (opponent) {
            // board, board, board, then a look at whoever sits across
            glanceIn -= dt;
            lookFor -= dt;
            if (glanceIn <= 0) { glanceIn = 6 + Math.random() * 8; lookFor = 1.2 + Math.random(); }
            if (lookFor > 0) { // at the person across the table, not at a spectator's camera
              if (mode === 'spectator') worldPos((p === near ? far : near).head, p.lookAt);
              else p.lookAt.copy(camera.position);
            }
            else if (Math.random() < dt * 0.6) p.lookAt.set((Math.random() - 0.5) * 0.4, TOP, (Math.random() - 0.5) * 0.35);
          } else p.lookAt.set(0, TOP, 0);
          p.dart = dart;
        }
        if (think) {
          thinkFor += dt;
          const p = personOf(think);
          if (thinkFor > nextGesture && !p.sore && !p.mover.busy && !p.other.busy && !opposite(p).mover.queue[0]?.strike && (p !== (viewSide > 0 ? near : far) || mode === 'spectator')) {
            p.play('think');
            nextGesture = thinkFor + 16 + Math.random() * 8;
          }
        }
      },
    };
  })();

  // ---- the seated head
  let mode = 'fpp';
  let viewSide = 1;
  let seatFrom = 1;
  let seatT = 1;
  let size = { w: 1, h: 1 };
  const portrait = () => size.w < size.h;
  const fits = new Map();
  const orbit = { yaw: 1.33, pitch: 0.2, dist: 2.05 };
  const NECK = V(0, 0.09, -0.08); // eyes, seen from the neck pivot

  function framing(side) {
    const k = side * (portrait() ? 2 : 1);
    if (!fits.has(k)) fits.set(k, fitView([0, SEAT.eyeY, side * SEAT.eyeZ], framePoints(side, portrait()), size.w / size.h, -side, 1.085));
    return fits.get(k);
  }

  const cam = (() => {
    const glance = { yaw: spring(0, 14, 0.86), pitch: spring(0, 14, 0.86), until: 0, at: null };
    const focus = spring(1.3, 13, 1), range = spring(0.55, 13, 1);
    const look = { yaw: 0, pitch: 0, vy: 0, vp: 0, zoom: 1, holding: false, since: 9, top: 0, topTo: 0 };
    let time = 0, lens = 60; // the seated lens, zoomed: the pointer's speed goes by it at any height
    const base = { eye: V(), yaw: 0, pitch: 0, fov: 60 }, above = { eye: V(), yaw: 0, pitch: 0, fov: 60 };
    const e1 = new THREE.Euler(0, 0, 0, 'YXZ');
    const q1 = new THREE.Quaternion(), pivot = V(), offset = V(), probe = V(), target = V();
    const test = new THREE.PerspectiveCamera();
    const corners = [-1, 1].flatMap((x) => [-1, 1].map((z) => V(x * 4 * SQ, TOP, z * 4 * SQ)));

    function baseFor(side, out) {
      const fit = framing(side);
      out.eye.set(0, SEAT.eyeY, side * SEAT.eyeZ);
      out.yaw = side > 0 ? 0 : Math.PI;
      out.pitch = fit.pitch;
      out.fov = fit.fov;
      return out;
    }

    /** Head pose: the look turns about the neck, so the eyes travel a little with it. */
    function pose(out, b, yaw, pitch) {
      e1.set(b.pitch, b.yaw, 0);
      pivot.copy(NECK).applyEuler(e1).negate().add(b.eye);
      e1.set(b.pitch + pitch, b.yaw + yaw, 0);
      out.quaternion.setFromEuler(e1);
      out.position.copy(NECK).applyEuler(e1).add(pivot);
      return out;
    }

    const inFrame = () => {
      test.updateMatrixWorld(true);
      test.updateProjectionMatrix();
      return corners.every((c) => { probe.copy(c).project(test); return Math.abs(probe.x) < 0.995 && Math.abs(probe.y) < 0.995; });
    };

    /** Largest share of a wanted glance that keeps all sixty-four squares in view. */
    function allowed(yaw, pitch) {
      test.fov = base.fov;
      test.aspect = size.w / size.h;
      let lo = 0, hi = 1;
      pose(test, base, yaw, pitch);
      if (inFrame()) return 1;
      for (let i = 0; i < 6; i++) {
        const mid = (lo + hi) / 2;
        pose(test, base, yaw * mid, pitch * mid);
        if (inFrame()) lo = mid; else hi = mid;
      }
      return lo;
    }

    const frozen = () => !!held || people.some((p) => p.mover.hover);
    let jolt = 1; // seconds / 0.25 since the camera was knocked

    return {
      nudge() { jolt = 0; },
      look,
      frozen,
      springs: { glance, focus, range },
      reset() {
        glance.yaw.set(0); glance.pitch.set(0); focus.set(1.3); range.set(0.55);
        glance.at = null;
        look.yaw = look.pitch = look.vy = look.vp = 0;
        look.zoom = 1;
        jolt = 1;
      },
      /** A pointer is doing something: forget any glance. */
      calm() { glance.at = null; glance.until = 0; glance.yaw.to = glance.pitch.to = 0; },
      glanceAt(where, seconds) {
        if (reducedMotion || mode !== 'fpp' || frozen() || seatT < 1) return;
        glance.at = where;
        glance.until = seconds;
        glance.scale = null;
      },
      drag(dx, dy) {
        const k = rad(lens) / size.h; // the view follows the pointer one to one
        look.holding = true;
        look.since = 0;
        look.yaw = clamp(look.yaw + dx * k, -rad(45), rad(45));
        look.vy = look.vy * 0.5 + dx * k * 30;
        let dp = dy * k;
        // looking further down brings the head over the board, up to straight above it
        if (look.topTo > 0 || look.pitch + dp < -rad(6)) {
          const t = look.topTo - dp * 3;
          look.topTo = clamp(t, 0, 1);
          dp = t < 0 ? -t / 3 : 0;
          look.vp = 0;
        }
        look.pitch = clamp(look.pitch + dp, -rad(15), rad(20));
        look.vp = look.vp * 0.5 + dp * 30;
      },
      update(dt) {
        const spectator = mode === 'spectator';
        if (spectator) {
          const d = orbit.dist;
          camera.position.set(Math.sin(orbit.yaw) * Math.cos(orbit.pitch) * d, 0.93 + Math.sin(orbit.pitch) * d, Math.cos(orbit.yaw) * Math.cos(orbit.pitch) * d);
          camera.lookAt(0.02, 0.9, 0);
          camera.fov = portrait() ? 68 : 40;
          camera.updateProjectionMatrix();
          focus.set(1 / Math.max(1, camera.position.length() - 0.2));
          range.set(0.22);
          return;
        }
        baseFor(viewSide, base);
        const hold = frozen() && seatT >= 1;
        if (!hold) {
          time += dt;
          // glance: the angle from here to the thing, a quarter of it, never more than 4 degrees
          if (glance.at && (glance.until -= dt) > 0) {
            target.copy(glance.at()).sub(base.eye);
            const flat = Math.hypot(target.x, target.z);
            let yaw = Math.atan2(-target.x, -target.z) - base.yaw;
            yaw = Math.atan2(Math.sin(yaw), Math.cos(yaw));
            yaw = clamp(yaw * 0.22, -rad(4), rad(4));
            const pitch = clamp((Math.atan2(target.y, flat) - base.pitch) * 0.16, -rad(2.5), rad(4));
            if (glance.scale == null) glance.scale = allowed(yaw, pitch);
            glance.yaw.to = yaw * glance.scale;
            glance.pitch.to = pitch * glance.scale;
          } else {
            glance.at = null;
            glance.yaw.to = glance.pitch.to = 0;
          }
          glance.yaw.step(dt);
          glance.pitch.step(dt);
          look.top = reducedMotion ? look.topTo : look.top + (look.topTo - look.top) * (1 - Math.exp(-dt * 14));
          // look-around: inertia for a moment after release, then back to the board
          if (!look.holding) {
            look.since += dt;
            look.yaw = clamp(look.yaw + look.vy * dt, -rad(45), rad(45));
            look.pitch = clamp(look.pitch + look.vp * dt, -rad(15), rad(20));
            const fade = Math.exp(-dt * 7);
            look.vy *= fade;
            look.vp *= fade;
            if (look.since > 1.5) {
              const back = Math.exp(-dt * 3.5);
              look.yaw *= back;
              look.pitch *= back;
            }
          }
        }
        let b = base;
        if (seatT < 1) {
          // one arc round the side of the table away from the clock
          seatT = Math.min(1, seatT + dt / 0.9);
          const a = baseFor(seatFrom, gliding);
          const e = minJerk(seatT);
          const angle = (seatFrom > 0 ? 0 : Math.PI) - e * Math.PI;
          const radius = SEAT.eyeZ + Math.sin(e * Math.PI) * 0.25;
          gliding2.eye.set(Math.sin(angle) * radius, SEAT.eyeY + Math.sin(e * Math.PI) * 0.22, Math.cos(angle) * radius);
          gliding2.yaw = angle;
          gliding2.pitch = a.pitch + (base.pitch - a.pitch) * e;
          gliding2.fov = a.fov + (base.fov - a.fov) * e;
          b = gliding2;
        }
        const seatFov = b.fov;
        if (look.top > 0.0005) {
          const e = minJerk(look.top);
          // the lens narrows as the head goes up, so the board stays as large as it was; the eye sits
          // just far enough back of its middle to look at it at 88 degrees
          const fov = (2 * Math.atan(0.32 / TOP_EYE / Math.min(1, size.w / size.h)) * 180) / Math.PI;
          const back = TOP_EYE * Math.tan(rad(2));
          above.eye.set(Math.sin(b.yaw) * back, TOP + TOP_EYE, Math.cos(b.yaw) * back).sub(b.eye).multiplyScalar(e).add(b.eye);
          above.yaw = b.yaw;
          above.pitch = b.pitch + (-rad(88) - b.pitch) * e;
          above.fov = b.fov + (fov - b.fov) * e;
          b = above;
        }
        // breathing and a slow, never repeating drift of posture: under 2 mm and 0.15 degrees
        const still_ = reducedMotion ? 0 : 1;
        const breath = Math.sin(time * Math.PI * 0.5) * 0.0011 * still_;
        const dy = rad(0.07) * (Math.sin(time * 0.37) * 0.6 + Math.sin(time * 0.91 + 1.3) * 0.4) * still_;
        const dp = rad(0.06) * (Math.sin(time * 0.29 + 2) * 0.6 + Math.sin(time * 0.77) * 0.4) * still_;
        const seated = 1 - look.top; // from above there is nothing to turn toward
        pose(camera, b, (look.yaw + glance.yaw.x) * seated + dy, (look.pitch + glance.pitch.x) * seated + dp);
        camera.position.y += breath;
        camera.position.x += 0.0008 * Math.sin(time * 0.53) * still_;
        if (jolt < 1) {
          jolt = Math.min(1, jolt + dt / 0.25);
          const k = frozen() || pointers ? 0 : jolt < 0.16 ? jolt / 0.16 : ((1 - jolt) / 0.84) ** 2;
          camera.quaternion.premultiply(q1.setFromAxisAngle(UP, viewSide * rad(1.2) * k));
          camera.position.x -= 0.006 * k;
        }
        lens = Math.max(Math.min(40, seatFov), seatFov * look.zoom);
        // zoom magnifies by the same amount whatever the lens: by the tangents, not the angles
        camera.fov = (2 * Math.atan(Math.tan(rad(b.fov) / 2) * (Math.tan(rad(lens) / 2) / Math.tan(rad(seatFov) / 2)))) / rad(1);
        camera.updateProjectionMatrix();
        // refocus like eyes: onto the face when looking up, onto the board whenever hands are on it
        const up = glance.pitch.to > rad(1.5) || look.pitch > rad(5);
        const face = !frozen() && up;
        focus.to = face ? 1 / camera.position.distanceTo(worldPos((viewSide > 0 ? far : near).head, probe)) : 1.3 + (1 / (camera.position.y - TOP) - 1.3) * look.top;
        range.to = face ? 0.16 : 0.55; // on the board: everything from the near rank to the far one
        focus.step(dt);
        range.step(dt);
        // your own head and torso are not in your eyes
        const own = (seatT < 0.5 ? seatFrom : viewSide) > 0 ? near : far;
        for (const p of people) for (const part of ['head', 'eyes', 'hair', 'body']) if (p.parts[part]) p.parts[part].visible = p !== own;
      },
    };
  })();
  const gliding = { eye: V(), yaw: 0, pitch: 0, fov: 60 };
  const gliding2 = { eye: V(), yaw: 0, pitch: 0, fov: 60 };

  // ---- marks: light and inlay on the wood, pooled so nothing is built during play
  const marksGroup = new THREE.Group();
  scene.add(marksGroup);
  let marks = {};
  const soft_ = (draw) => canvasTexture(256, draw);
  const rounded = (g, inset, r) => {
    g.beginPath();
    g.roundRect(inset, inset, 256 - inset * 2, 256 - inset * 2, r);
  };
  const tex = {
    fill: soft_((g) => { g.filter = 'blur(9px)'; g.fillStyle = '#fff'; rounded(g, 16, 14); g.fill(); }),
    frame: soft_((g) => { g.filter = 'blur(2px)'; g.strokeStyle = '#fff'; g.lineWidth = 11; rounded(g, 13, 16); g.stroke(); }),
    dot: soft_((g) => { g.filter = 'blur(3px)'; g.fillStyle = '#fff'; g.beginPath(); g.arc(128, 128, 36, 0, 7); g.fill(); }),
    ring: soft_((g) => { g.filter = 'blur(2px)'; g.strokeStyle = '#fff'; g.lineWidth = 15; g.beginPath(); g.arc(128, 128, 112, 0, 7); g.stroke(); }),
    glow: soft_((g) => {
      const r = g.createRadialGradient(128, 128, 0, 128, 128, 128);
      r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.55, 'rgba(255,255,255,0.7)'); r.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = r; g.fillRect(0, 0, 256, 256);
    }),
  };
  const ink = (color, opacity, extra) => new THREE.MeshBasicMaterial({ color, opacity, transparent: true, depthWrite: false, toneMapped: false, ...extra });
  const KINDS = {
    //        material                                                      size        lift    pool
    last: [ink(0xe0a03a, 0.5, { alphaMap: tex.fill }), SQ, 0.0003, 2],
    mark: [ink(0x8e2a14, 0.5, { alphaMap: tex.fill }), SQ, 0.00035, 16],
    selected: [ink(0xe8a53a, 0.55, { alphaMap: tex.fill }), SQ, 0.0004, 1],
    check: [ink(0xc4180a, 0.9, { alphaMap: tex.glow }), SQ * 1.35, 0.0005, 1],
    dot: [ink(0x1f1006, 0.62, { alphaMap: tex.dot }), SQ, 0.0006, 30],
    ring: [ink(0x241205, 0.66, { alphaMap: tex.ring }), SQ, 0.0007, 12],
    over: [ink(0xf6e2bc, 0.8, { alphaMap: tex.frame }), SQ, 0.0009, 1],
    cursor: [ink(0xffcf70, 0.95, { alphaMap: tex.frame }), SQ * 1.08, 0.0011, 1],
  };
  const plane = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  const pools = Object.fromEntries(Object.entries(KINDS).map(([name, [material, s, , n]]) => [name, Array.from({ length: n }, () => {
    const m = new THREE.Mesh(plane, material);
    m.scale.set(s, 1, s);
    m.visible = false;
    m.renderOrder = 2;
    marksGroup.add(m);
    return m;
  })]));
  const arrowInk = ink(0x8f4f08, 0.74, { side: THREE.DoubleSide });
  const lastInk = ink(0x2f8a5b, 0.6, { side: THREE.DoubleSide }); // the other player's last move, fainter than your own arrows
  const ghostInk = ink(0x3fae74, 0.34, { side: THREE.DoubleSide, depthTest: false }); // the part of it that pieces hide
  const arrowCache = new Map();
  const arrows = new THREE.Group();
  marksGroup.add(arrows);
  /** A flat inlaid arrow; a knight's turns the corner. */
  function arrow(from, to, paint = arrowInk) {
    const k = `${nearColor}${from}${to}${paint.id}`;
    if (!arrowCache.has(k)) {
      const a = squareAt(from), b = squareAt(to);
      const df = Math.abs(to.charCodeAt(0) - from.charCodeAt(0)), dr = Math.abs(to[1] - from[1]);
      const path = [a];
      if ((df === 1 && dr === 2) || (df === 2 && dr === 1)) path.push(dr === 2 ? V(a.x, a.y, b.z) : V(b.x, a.y, a.z));
      path.push(b);
      const wide = paint === lastInk ? 1.2 : 1, barb = paint === lastInk ? 2.3 : 2.6; // part of it lies behind the piece that moved
      const w = 0.0075 * wide, head = 0.021 * wide, pts = [], tri = (p, q, r) => pts.push(p.x, p.y, p.z, q.x, q.y, q.z, r.x, r.y, r.z);
      const dirs = path.slice(1).map((p, i) => p.clone().sub(path[i]).normalize());
      const side = (dir) => V(dir.z, 0, -dir.x).multiplyScalar(w);
      for (let i = 0; i < path.length - 1; i++) {
        const dir = dirs[i], n = side(dir);
        // legs share a mitred corner, so the see-through paint never doubles up
        const s = path[i].clone().addScaledVector(dir, i === 0 ? SQ * (paint === lastInk ? 0.1 : 0.38) : 0);
        const e = path[i + 1].clone().addScaledVector(dir, i === path.length - 2 ? -Math.min(head * 1.4, path[i + 1].distanceTo(path[i]) - 2 * w) : 0);
        const ns = i === 0 ? n : n.clone().add(side(dirs[i - 1])), ne = i === path.length - 2 ? n : n.clone().add(side(dirs[i + 1]));
        tri(s.clone().add(ns), s.clone().sub(ns), e.clone().add(ne));
        tri(e.clone().add(ne), s.clone().sub(ns), e.clone().sub(ne));
        if (i === path.length - 2) {
          const tip = path[i + 1].clone().addScaledVector(dir, head * 0.25);
          tri(e.clone().addScaledVector(n, barb), e.clone().addScaledVector(n, -barb), tip);
        }
      }
      const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const m = new THREE.Mesh(geometry, paint);
      m.position.y = 0.0012;
      m.renderOrder = 3;
      if (paint === lastInk) m.add(Object.assign(new THREE.Mesh(geometry, ghostInk), { renderOrder: 3 }));
      arrowCache.set(k, m);
    }
    return arrowCache.get(k);
  }
  function syncMarks() {
    const used = {};
    const put = (kind, sq) => {
      const i = (used[kind] = (used[kind] || 0) + 1) - 1;
      const m = pools[kind][i];
      if (!m) return;
      squareAt(sq, m.position).y += KINDS[kind][2];
      m.visible = true;
    };
    if (marks.last) { put('last', marks.last.from); put('last', marks.last.to); }
    if (marks.selected) put('selected', marks.selected);
    if (marks.check) put('check', marks.check);
    for (const sq of marks.highlights || []) put('mark', sq);
    for (const t of marks.targets || []) {
      put(t.capture ? 'ring' : 'dot', t.square);
    }
    if (marks.over) put('over', marks.over);
    if (marks.cursor) put('cursor', marks.cursor);
    for (const [kind, pool] of Object.entries(pools)) pool.forEach((m, i) => { m.visible = i < (used[kind] || 0); });
    arrows.clear();
    if (marks.last?.arrow) arrows.add(arrow(marks.last.from, marks.last.to, lastInk));
    for (const a of marks.arrows || []) arrows.add(arrow(a.from, a.to));
  }

  // ---- picking
  const squareUnder = (p) => {
    if (!p) return null;
    const s = nearColor === 'w' ? 1 : -1;
    const f = Math.floor((s * p.x) / SQ + 4), r = Math.floor(4 - (s * p.z) / SQ);
    return f >= 0 && f < 8 && r >= 0 && r < 8 ? String.fromCharCode(97 + f) + (r + 1) : null;
  };
  const screenOf = (sq) => {
    const r = canvas.getBoundingClientRect();
    camera.updateMatrixWorld();
    const p = squareAt(sq).project(camera);
    return { x: ((p.x + 1) / 2) * r.width + r.left, y: ((1 - p.y) / 2) * r.height + r.top };
  };

  /** The square of the nearest man, among those allowed, whose mesh is under the pointer. */
  function manUnder(allowed) {
    let square = null, best = Infinity;
    for (const [sq, man] of map) {
      if (!allowed(man, sq)) continue;
      const hit = ray.intersectObject(man.mesh, true)[0];
      if (hit && hit.distance < best) { best = hit.distance; square = sq; }
    }
    return square;
  }

  function pick(clientX, clientY, { touch = false, targets = [] } = {}) {
    touching = touch;
    cam.calm();
    castRay(clientX, clientY);
    const c = clockGroup.position;
    box.min.set(c.x + 0.30, TABLE, c.z - 0.19);
    box.max.set(c.x + 0.48, TABLE + 0.14, c.z + 0.19);
    if (ray.ray.intersectBox(box, hitPoint)) { // only when nothing nearer is under the pointer
      const at = hitPoint.distanceTo(ray.ray.origin);
      const onBoard = squareUnder(onPlane(TOP)) ? hitPoint.distanceTo(ray.ray.origin) : Infinity;
      const onMan = ray.intersectObjects([...map.values()].map((m) => m.mesh))[0]?.distance ?? Infinity;
      if (at < Math.min(onBoard, onMan)) return { kind: 'clock' };
    }
    const flat = squareUnder(onPlane(TOP));
    const aim = targets.includes(flat) ? flat : null;
    const side = toMove || (viewSide > 0 ? nearColor : other(nearColor));
    let sq = null, own = null;
    if (held?.mode === 'drag') sq = aim || manUnder((m, s) => targets.includes(s)) || flat;
    else {
      if (targets.length) {
        // the chosen piece or a victim seen on top, else a legal square even behind a tall piece
        const top = manUnder(() => true);
        sq = top && (map.get(top) === held?.man || targets.includes(top)) ? top : aim;
      }
      if (!sq) sq = own = manUnder((m) => m.color === side);
      if (!sq) sq = manUnder((m) => m.color !== side) || flat;
    }
    const onChosen = !!held && map.get(sq) === held.man;
    if (touch && !own && !onChosen && targets.length && !targets.includes(sq)) {
      let near24 = 24;
      for (const t of targets) {
        const p = screenOf(t);
        const d = Math.hypot(p.x - clientX, p.y - clientY);
        if (d < near24) { near24 = d; sq = t; }
      }
    }
    if (!sq) return null;
    const man = map.get(sq);
    const hit = man ? { kind: 'square', square: sq, piece: { type: man.type, color: man.color } } : { kind: 'square', square: sq };
    // the chosen man can cover a square he may go to: the controls decide which was meant
    if (onChosen && aim) hit.behind = { square: aim, at: screenOf(aim), from: screenOf(sq) };
    return hit;
  }

  // ---- thinning the own arm over squares that matter
  const probe = V(), eyeTurn = new THREE.Quaternion();
  function cutHoles(dt) {
    const mine = viewSide > 0 ? near : far;
    faceLight.intensity = mode === 'fpp' ? place.face.intensity : 0; // from the side it has nobody to follow and would light the board
    for (const p of people) {
      const own = p === mine && mode === 'fpp' && seatT >= 1;
      // in your own eyes the shoulders stay back and the arm does the reaching
      p.bend = own ? 0.4 : 1;
      p.own = own;
      p.maxStretch = own ? 1.7 : 1.35;
      p.sprawl(!own); // the one you look at rests both hands beside the board
      if (!own && mode === 'fpp') {
        const z = p === near ? 1 : -1;
        worldPos((p === near ? near : far).head, faceLight.target.position);
        // from the side and a little forward: shape for a nose and a cheek, without a hard edge down the chin
        // a polished face takes it nearer the front, so no edge runs down the lips and neck
        const [side, ahead] = p.entry.face ? [0.6, 0.55] : [0.8, 0.25];
        faceLight.position.set(-side * z, faceLight.target.position.y + 0.05, faceLight.target.position.z + z * ahead);
        faceLight.target.updateMatrixWorld();
        // the catchlight rides just above the iris, on the side the face light comes from
        const e = camera.matrixWorld.elements;
        glints.get(p).copy(p.eyeFwd[0]).applyQuaternion(p.eyes[0].getWorldQuaternion(eyeTurn))
          .addScaledVector(probe.set(e[4], e[5], e[6]), 0.36).addScaledVector(probe.set(e[0], e[1], e[2]), -0.05 * z)
          .transformDirection(camera.matrixWorldInverse);
      }
      const u = holes.get(p);
      // a swung arm shows more of its sleeve, so the faded end moves up to the shoulder
      // your own arm thins whenever it has left its rest, except to shake hands; the other player's stays solid
      const away = (h) => h.hover || h.wrist.distanceToSquared(h.restWrist) > 0.0009;
      const working = own && (held?.hand.person === p || (![p.mover, p.other].some((h) => h.queue.some((q) => q.solid)) && (p.mover.queue.length > 0 || away(p.mover) || away(p.other))));
      u.uSolid.value = clamp(u.uSolid.value + (held?.hand.person === p ? dt : -dt) / 0.08, 0, 1);
      u.uFade.value = clamp(u.uFade.value + (working ? dt : -dt) / 0.08, 0, 1);
      under.get(p).visible = own;
      if (!own) { u.uCut.value.set(0, 0); continue; }
      // broad shoulders sit inside your own picture at rest, so a resting arm of theirs starts further down
      // (`cut`, metres down the arm from the shoulder). An arm at work keeps its sleeve, and a swung one shows more of it
      for (const [i, h] of [p.hands.R, p.hands.L].entries()) {
        const busy = h.queue.length > 0 || away(h) || held?.hand === h;
        const goal = h.queue[0]?.home ? 0.2 : h.queue[0]?.strike || h.queue[0]?.shake || h.queue[0]?.rub ? -0.06 : busy ? 0.1 : p.entry.cut ?? 0.1;
        const now = u.uCut.value.getComponent(i);
        u.uCut.value.setComponent(i, now ? now + clamp(goal - now, -0.7 * dt, 2.5 * dt) : goal); // the shoulder leaves fast
      }
      camera.updateMatrixWorld();
      if (held?.hand.person === p) {
        gripAt.copy(held.man.pos).y += held.man.gripY;
      }
      u.uGrip.value.copy(gripAt).applyMatrix4(camera.matrixWorldInverse);
    }
  }

  // ---- post
  let composer = null, focusPass = null;
  const finish = new ShaderPass(FinishShader);
  function buildPost() {
    composer?.passes.forEach((pass) => pass.dispose?.());
    composer?.dispose();
    composer = focusPass = null;
    const t = TIERS[level];
    mirrored.visible = level !== 'low'; // the phone tier keeps its draw calls
    if (!t.post) return;
    composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType }));
    focusPass = new SceneFocusPass(scene, camera);
    composer.addPass(focusPass);
    if (t.ao) {
      const ao = new GTAOPass(scene, camera, 1, 1);
      ao.updateGtaoMaterial({ radius: 0.045, distanceExponent: 1.4, thickness: 0.02, samples: 8, distanceFallOff: 1, scale: 1.25 });
      ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, rings: 2, samples: 8 });
      ao.blendIntensity = 0.95;
      // flat overlays and the photograph are not surfaces that occlude, and hair cards would
      // count as solid plates (this pass ignores their transparency)
      const hide = ao._overrideVisibility.bind(ao), show = ao._restoreVisibility.bind(ao);
      // read at each frame: the people in the seats can change
      const flats = () => [room, mirrored, clockShade, decals, marksGroup, catcher, ...floorShade, ...under.values(), ...people.flatMap((p) => [...p.shells, p.parts.hair]).filter(Boolean)];
      let were = [];
      ao._overrideVisibility = () => {
        hide();
        // a see-through arm must not darken the board behind it
        const all = [...flats(), ...people.filter((p) => holes.get(p).uFade.value > 0.02).map((p) => p.parts.arms)];
        were = all.map((o) => [o, o.visible]);
        for (const o of all) o.visible = false;
      };
      ao._restoreVisibility = () => { show(); for (const [o, visible] of were) o.visible = visible; };
      // contact occlusion is soft: half resolution costs a quarter and looks the same
      const sized = ao.setSize.bind(ao);
      ao.setSize = (w, h) => sized(Math.ceil(w / 2), Math.ceil(h / 2));
      composer.addPass(ao);
    }
    composer.addPass(new OutputPass());
    composer.addPass(finish);
  }

  function resize() {
    const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
    size = { w, h };
    const t = TIERS[level];
    const dpr = Math.min(window.devicePixelRatio || 1, t.dpr[Math.min(dprStep, t.dpr.length - 1)]);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    if (composer) {
      composer.setPixelRatio(dpr);
      composer.setSize(w, h);
      focusPass.uniforms.texel.value.set(1 / (w * dpr), 1 / (h * dpr));
      focusPass.uniforms.radius.value = 7 * dpr * (h / 900);
    }
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    key.shadow.needsUpdate = true;
    fits.clear();
  }

  function applyTier() {
    const t = TIERS[level];
    if (key.shadow.mapSize.x !== t.shadow) {
      key.shadow.mapSize.set(t.shadow, t.shadow);
      key.shadow.map?.dispose();
      key.shadow.map = null;
    }
    buildPost();
    resize();
  }

  // ---- frame
  let last = 0;
  let ticks = 0;
  const frames = new Float32Array(90);
  let count = 0;
  let fps = 0;
  let stats = { draws: 0, triangles: 0 };
  let adapt = !tier;
  let rockerAngle = 0;
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), qt = new THREE.Quaternion(), s3 = V(), p3 = V();

  function placePieces(dt) {
    for (const man of men) {
      man.mesh.visible = !man.hidden;
      if (man.held) {
        man.held.palm(man.pos);
        man.pos.y -= man.h * 0.45;
        man.tilt.set(0.25, 0, 0.1);
      }
      man.mesh.position.copy(man.pos);
      man.mesh.quaternion.setFromAxisAngle(UP, man.yaw);
      const angle = man.tilt.length();
      if (angle > 1e-4) man.mesh.quaternion.premultiply(qt.setFromAxisAngle(p3.set(man.tilt.z, 0, -man.tilt.x).normalize(), angle));
    }
    for (const k of lookingBack ? [] : kings) {
      // the mated king rocks over the edge of its base and lands
      k.t = Math.min(1, k.t + dt / 0.62);
      const bounce = k.t < 0.72 ? (k.t / 0.72) ** 2 : 1 - Math.sin(((k.t - 0.72) / 0.28) * Math.PI) * 0.07;
      const a = bounce * (Math.PI / 2 - Math.atan2(0.004, k.man.h));
      p3.set(k.man.pos.x, k.man.pos.y, k.man.pos.z).addScaledVector(k.dir, k.man.baseR);
      qt.setFromAxisAngle(s3.set(k.dir.z, 0, -k.dir.x), a);
      k.man.mesh.position.sub(p3).applyQuaternion(qt).add(p3);
      k.man.mesh.quaternion.premultiply(qt);
      if (!k.hit && k.t >= 0.72) {
        k.hit = true;
        contact('topple', k.man);
      }
    }
    let i = 0;
    for (const man of men) {
      const floor = Math.abs(man.pos.x) < HALF && Math.abs(man.pos.z) < HALF ? TOP : TABLE;
      reflect(man.twin, man.mesh, floor);
      if (man.hidden) man.twin.visible = false;
      if (man.hidden || i >= 64) continue;
      const s = man.baseR * 3.2 * Math.max(0, 1 - (man.pos.y - floor) / 0.09);
      m4.compose(p3.set(man.pos.x, floor + 0.0004, man.pos.z), q.identity(), s3.set(s, 1, s));
      decals.setMatrixAt(i++, m4);
    }
    decals.count = i;
    decals.instanceMatrix.needsUpdate = true;
  }

  const quiet = () => !held && !glides.length && seatT >= 1 && people.every((p) => !p.mover.busy);

  function watchFrameTime(ms) {
    frames[count++ % 90] = ms;
    if (count % 90) return;
    const median = Float32Array.from(frames).sort()[45];
    fps = Math.round(1000 / median);
    if (!adapt || median <= (level === 'low' ? 34 : 18) || !quiet()) return;
    // lower the internal resolution in small steps before any effect is dropped
    if (dprStep < TIERS[level].dpr.length - 1) dprStep++;
    else if (level !== 'low') { level = level === 'high' ? 'medium' : 'low'; dprStep = 0; applyTier(); return; }
    resize();
  }

  function frame(now = performance.now()) {
    const dt = last ? Math.min(0.1, Math.max(0, (now - last) / 1000)) : 1 / 60;
    if (last) watchFrameTime(now - last);
    last = now;
    for (let i = timers.length - 1; i >= 0; i--) {
      timers[i].ms -= dt * 1000;
      if (timers[i].ms <= 0) timers.splice(i, 1)[0].fn(false);
    }
    for (let i = glides.length - 1; i >= 0; i--) {
      const g = glides[i];
      g.t = Math.min(1, g.t + (dt * 1000) / g.ms);
      g.man.pos.lerpVectors(g.from, g.man.home, minJerk(g.t));
      g.man.pos.y += g.arc * Math.sin(Math.PI * g.t);
      g.man.tilt.set(0, 0, 0);
      if (g.t >= 1) glides.splice(i, 1);
    }
    if (stillness.length && handsIdle()) stillness.splice(0).forEach((done) => done());
    idle.update(dt);
    soreness();
    for (const p of people) p.update(dt, now);
    placePieces(dt);
    dip(dt);
    cam.update(dt);
    cutHoles(dt);
    // straight above, lamp highlights lie as pale patches beside the board and reflections trail
    // off the corner pieces like motion blur: flag both off as the head comes over
    const flag = mode === 'fpp' ? Math.min(1, cam.look.top * 1.8) : 0;
    shine.value = (1 - flag) * place.gloss;
    for (const m of lacquer) {
      m.userData.gloss ??= [m.specularIntensity, m.clearcoat];
      [m.specularIntensity, m.clearcoat] = m.userData.gloss.map((g) => g * (1 - 0.85 * flag) * place.gloss);
    }
    rocker.rotation.x += (rockerAngle - rocker.rotation.x) * (1 - Math.exp(-dt * 30));
    const tall = portrait() && mode === 'fpp';
    const at = tall ? clockAt(viewSide, true) : null;
    clockGroup.position.set(at ? at[0] - 0.39 : 0, 0, at ? at[2] : 0);
    clockShine.position.copy(clockGroup.position);
    if (focusPass) {
      focusPass.uniforms.focus.value = cam.springs.focus.x;
      focusPass.uniforms.range.value = cam.springs.range.x;
      finish.uniforms.time.value = (now % 977) / 977;
      const blow = !reducedMotion && mode === 'fpp' && viewer().hurt;
      finish.uniforms.smear.value = blow && blow.t < 0.14 ? 0.006 * (1 - blow.t / 0.14) : 0;
      // a warm flush on the side of the screen that was hit
      const sting = mode === 'fpp' && viewer().sore;
      finish.uniforms.flush.value.x = sting ? smooth(0, 0.12, sting.t) * (1 - smooth(0.5, 1.6, sting.t)) : 0;
      if (sting) finish.uniforms.flush.value.y = camera.matrixWorld.elements[0] > 0 ? 1 : -1;
    }
    // breathing alone does not need a new shadow map sixty times a second
    renderer.shadowMap.needsUpdate = !quiet() || (ticks++ & 1) === 0;
    renderer.info.reset();
    if (composer) composer.render(dt);
    else renderer.render(scene, camera);
    stats.draws = renderer.info.render.calls;
    stats.triangles = renderer.info.render.triangles;
  }

  // ---- public
  Object.assign(view, {
    reset,
    play,
    sync,
    show,
    select,
    hover,
    drag,
    drop,
    pick,
    screenOf,
    setSeat(color) {
      const side = sideOf(color);
      if (side === viewSide) return;
      release();
      seatFrom = viewSide;
      viewSide = side;
      seatT = reducedMotion ? 1 : 0;
      cam.calm();
      cam.look.yaw = cam.look.pitch = cam.look.vy = cam.look.vp = 0;
    },
    setMode(next) {
      mode = next === 'spectator' ? 'spectator' : 'fpp';
      if (mode === 'spectator') for (const p of people) for (const m of Object.values(p.parts)) m.visible = true;
    },
    look(dx, dy) {
      if (mode === 'spectator') {
        orbit.yaw -= dx * 0.005;
        orbit.pitch = clamp(orbit.pitch + dy * 0.004, 0.02, 1.1);
        return;
      }
      cam.calm();
      cam.drag(dx, dy);
    },
    releaseLook() {
      const look = cam.look;
      look.holding = false;
      if (look.topTo > 0.8) look.topTo = 1; // close enough: settle straight above, and stay there
      else if (look.topTo < 0.12) look.topTo = 0;
    },
    zoom(delta) {
      if (mode === 'spectator') orbit.dist = clamp(orbit.dist * (1 + delta * 0.001), 1.1, 2.7);
      else cam.look.zoom = clamp(cam.look.zoom * (1 + delta * 0.001), 0.55, 1);
    },
    marks(next) {
      marks = next || {};
      syncMarks();
    },
    clock({ w, b, running, phase }) {
      toMove = running;
      for (let i = 0; i < 2; i++) {
        const f = faces[i];
        const c = i === 0 ? nearColor : other(nearColor);
        const ms = c === 'w' ? w : b;
        // redraw only when the shown digits change
        const shown = ms < 20000 ? Math.ceil(Math.max(0, ms) / 100) : Math.ceil(ms / 1000) * 10;
        if (f.key === shown && f.running === (running === c) && f.colour === c) continue;
        f.key = shown;
        f.running = running === c;
        f.colour = c;
        drawLcd(f.g, 448, 256, clockText(ms), c === 'w' ? 'WHITE' : 'BLACK', f.running, ms <= 0);
        f.tex.needsUpdate = true;
      }
      // the running player's button stands up; a press on its way holds the rocker
      if (running && !pressPending) rockerAngle = running === nearColor ? -0.085 : 0.085;
      else if (phase === 'setup') rockerAngle = 0;
    },
    thinking: (color, on) => idle.thinking(color, on),
    lowTime: (color, on) => idle.low(color, on),
    setPlace,
    setPeople,
    antic,
    offerHand,
    answerHand,
    frame,
    resize,
    info: () => ({ tier: level, fps, dpr: renderer.getPixelRatio(), ...stats }),
    dispose() {
      canvas.removeEventListener('pointerdown', pointerDown);
      for (const type of ['pointerup', 'pointercancel', 'blur']) removeEventListener(type, pointerUp);
      composer?.dispose();
      renderer.dispose();
      scene.traverse((o) => {
        o.geometry?.dispose();
        for (const m of [o.material].flat().filter(Boolean)) {
          for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
          m.dispose();
        }
      });
    },
  });

  // for tools/view.html: measured reach, grip and camera
  view.debug = {
    holes, under, THREE, scene, camera, renderer, people, map, orbit, room, squareAt, cam,
    get near() { return near; },
    get far() { return far; },
    lights: [key, rim, soft],
    get men() { return men; },
    get held() { return held; },
    get composer() { return composer; },
    get nearColor() { return nearColor; },
    get viewSide() { return viewSide; },
    setTier(t) { level = t; dprStep = 0; adapt = false; applyTier(); },
    grips() {
      const out = [];
      for (const p of people) for (const [r, g] of p.mover.rig.pinches) out.push({ who: p === near ? 'near' : 'far', r: r / 1e4, errorMm: +(g.error * 1000).toFixed(2) });
      return out;
    },
    /** Distance from the wanted wrist to the solved wrist, over every square. */
    reach(person) {
      const hand = person.mover;
      const out = [];
      for (let f = 0; f < 8; f++) {
        for (let r = 0; r < 8; r++) {
          const sq = 'abcdefgh'[f] + (r + 1);
          const g = hand.grip(squareAt(sq).add(V(0, 0.06, 0)), 0.01);
          hand.wrist.copy(g.wrist);
          hand.quat.copy(g.quat);
          const s = person.reach(hand);
          person.applyLean(s, 0, hand.S === 'R' ? 1 : -1);
          person.solve(hand, 0);
          const wrist = worldPos(hand.rig.hand, V());
          const stretch = hand.rig.fore.position.length() / hand.rig.restFore.length();
          out.push({ sq, miss: +(wrist.distanceTo(g.wrist) * 1000).toFixed(1), lean: +s.toFixed(2), stretch: +stretch.toFixed(2) });
          hand.wrist.copy(hand.restWrist);
          hand.quat.copy(hand.restQuat);
        }
      }
      return out;
    },
  };

  // ---- warm up: every program, texture, pass and clip before the loading screen clears
  applyTier();
  const all = [];
  scene.traverse((o) => {
    if (o.isMesh && !o.visible) { all.push(o); o.visible = true; }
    for (const m of [o.material].flat().filter(Boolean)) for (const v of Object.values(m)) if (v?.isTexture && v.image) renderer.initTexture(v);
  });
  const warm = ['wK', 'bK', 'wQ', 'bQ'].map((n) => { const m = parts[n].clone(); scene.add(m); return m; });
  arrows.add(arrow('g1', 'f3'), arrow('g1', 'f3', lastInk));
  for (const p of people) warmUp(p);
  await renderer.compileAsync(scene, camera);
  camera.position.set(0, SEAT.eyeY, SEAT.eyeZ);
  camera.lookAt(0, TOP, 0);
  if (composer) composer.render(0.016);
  else renderer.render(scene, camera);
  for (const m of all) m.visible = false;
  for (const m of warm) scene.remove(m);
  arrows.clear();
  onProgress(1);
  return view;
}
