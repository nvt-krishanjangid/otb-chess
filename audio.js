// Wood and clock cues are recordings from assets/audio/; synthesis covers the struck tones,
// the low-time cues, and any recording that fails to load. Everything goes through one
// panner -> master -> compressor chain with a shared send to a short lounge reverb.

import { PLACES } from './catalog.js';

// Recorded variants per cue, as file names in assets/audio/. An empty list means synthesis.
const numbered = (cue, count) => Array.from({ length: count }, (_, i) => `${cue}-${i + 1}.wav`);
export const SAMPLES = {
  place: numbered('place', 10),
  capture: numbered('capture', 4),
  press: numbered('press', 5),
  topple: numbered('topple', 2),
  check: ['bell-alt.wav'], // a desk bell, played low and damped until it sounds like struck brass
  mate: ['mate-chord.wav'],
  ambience: ['fire-loop.wav'],
  // play-fighting: the smack or the blow, and the person hit saying so, one voice per character model
  slap: ['slap-1.wav'],
  punch: ['punch-1.wav'],
  'aah-f': ['aah-f.wav'],
  'aah-m': ['aah-m.wav'],
  'huh-f': ['huh-f.wav'], // an offered hand swatted away
  'huh-m': ['huh-m.wav'],
};

export const PIECE_PITCH = { p: 420, n: 360, b: 350, r: 330, q: 290, k: 260 };

const db = (value) => 10 ** (value / 20);

// For recordings: heavier pieces play lower (rate) and fuller (low shelf, dB).
export const VOICING = {
  p: { rate: 1.03, body: 0, gain: 0.8 },
  n: { rate: 0.98, body: 1, gain: 0.9 },
  b: { rate: 0.96, body: 1.5, gain: 0.9 },
  r: { rate: 0.93, body: 2.5, gain: 0.95 },
  q: { rate: 0.91, body: 3, gain: 1 },
  k: { rate: 0.9, body: 3.5, gain: 1 },
};
// every recording is levelled to these peaks, whatever it was recorded at
const LEVEL = { place: 0.6, capture: 0.5, press: 0.45, topple: 0.6, check: 0.5, mate: 0.6, slap: 0.45, punch: 0.35, 'aah-f': 0.32, 'aah-m': 0.32, 'huh-f': 0.32, 'huh-m': 0.32 };
LEVEL.ambience = LEVEL.place * db(-38); // the fire is barely there under the knocks

// Any variant but the one just played.
export function pickVariant(count, last, random = Math.random) {
  if (count < 2) return 0;
  if (last < 0) return Math.floor(random() * count);
  const next = Math.floor(random() * (count - 1));
  return next >= last ? next + 1 : next;
}

function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// RBJ biquad, in place. freq may be a function of seconds for sweeps.
function filter(data, rate, type, freq, q = 0.707) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0, b0, b1, b2, a1, a2;
  for (let i = 0; i < data.length; i++) {
    if (i === 0 || (typeof freq === 'function' && i % 64 === 0)) {
      const w = (2 * Math.PI * (typeof freq === 'function' ? freq(i / rate) : freq)) / rate;
      const cos = Math.cos(w), alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha;
      if (type === 'lowpass') [b0, b1, b2] = [(1 - cos) / 2, 1 - cos, (1 - cos) / 2];
      else if (type === 'highpass') [b0, b1, b2] = [(1 + cos) / 2, -1 - cos, (1 + cos) / 2];
      else [b0, b1, b2] = [alpha, 0, -alpha];
      b0 /= a0; b1 /= a0; b2 /= a0;
      a1 = (-2 * cos) / a0;
      a2 = (1 - alpha) / a0;
    }
    const x = data[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    data[i] = y;
  }
  return data;
}

// A damped sine; t60 is the time it takes to fall by 60 dB. freq may glide to freqEnd.
function partial(out, rate, at, freq, gain, t60, { attack = 0.0006, freqEnd = freq } = {}) {
  const start = Math.round(at * rate);
  const length = Math.min(out.length - start, Math.round(t60 * rate));
  let phase = 0;
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    phase += (2 * Math.PI * (freq + (freqEnd - freq) * (i / length))) / rate;
    out[start + i] += gain * Math.sin(phase) * Math.exp((-6.9 * t) / t60) * Math.min(1, t / attack);
  }
}

function burst(rate, random, seconds, tail = seconds) {
  const data = new Float32Array(Math.round(tail * rate));
  const length = Math.round(seconds * rate);
  for (let i = 0; i < length; i++) data[i] = (random() * 2 - 1) * (1 - i / length);
  return data;
}

function add(out, rate, at, data, gain = 1) {
  const start = Math.round(at * rate);
  const length = Math.min(data.length, out.length - start);
  for (let i = 0; i < length; i++) out[start + i] += data[i] * gain;
}

// A weighted wooden piece landing on a wooden board: inharmonic piece modes, the board's
// own resonances excited by a noise impulse, a low thud from the weight, then the small
// second contact as the piece settles.
function knock(out, rate, random, at, f, gain = 1) {
  const hit = new Float32Array(Math.round(0.16 * rate));
  [[1, 1, 0.09], [2.32, 0.5, 0.055], [3.87, 0.28, 0.035], [5.6, 0.12, 0.02]].forEach(([ratio, level, t60]) =>
    partial(hit, rate, 0, f * ratio, level * 0.8, t60));
  for (const [mode, q, level] of [[185, 7, 2.6], [610, 11, 2.2], [1170, 13, 1.5], [1900, 14, 0.8]]) {
    add(hit, rate, 0, filter(burst(rate, random, 0.0025, 0.12), rate, 'bandpass', mode, q), level);
  }
  partial(hit, rate, 0, 110, 0.35, 0.07, { freqEnd: 85 });
  add(hit, rate, 0, filter(burst(rate, random, 0.004), rate, 'highpass', 2500), 0.25);
  filter(hit, rate, 'lowpass', 3200);
  add(out, rate, at, hit, gain);
  add(out, rate, at + 0.032, hit, gain * db(-14));
}

// A small struck bell: detuned partial pairs beat against each other, as metal does.
const BELL = [[1, 1, 1], [1.004, 0.55, 0.9], [2.003, 0.95, 0.7], [2.41, 0.5, 0.5], [3.01, 0.8, 0.45], [4.17, 0.5, 0.3], [5.43, 0.25, 0.2]];

function bell(out, rate, random, at, freq, gain, t60) {
  BELL.forEach(([ratio, level, decay]) => partial(out, rate, at, freq * ratio, gain * level, t60 * decay, { attack: 0.0015 }));
  add(out, rate, at, filter(burst(rate, random, 0.003), rate, 'highpass', 3000), gain * 0.2);
}

// A piano-like string: stretched harmonics, the high ones dying first, two strings per note
// and the soft thump of the hammer.
function piano(out, rate, random, at, freq, gain, t60) {
  for (let h = 1; h <= 9; h++) {
    const f = freq * h * Math.sqrt(1 + 0.0004 * h * h);
    for (const detune of [0.9993, 1.0007]) {
      partial(out, rate, at, f * detune, (gain * 0.5) / h ** 0.9, t60 / (1 + 0.35 * (h - 1)), { attack: 0.006 });
    }
  }
  add(out, rate, at, filter(burst(rate, random, 0.012), rate, 'lowpass', 900), gain * 0.5);
}

// Makes a decoded background recording loop without a seam, whatever padding the decoder left:
// both ends are skipped, and the second before the new end is blended into the start at equal
// power. Mixes in place; returns the loop points in seconds.
export function seamless(channels, rate) {
  const skip = Math.round(0.06 * rate);
  const blend = Math.round(rate);
  const end = channels[0].length - skip - blend;
  for (const data of channels) {
    for (let i = 0; i < blend; i++) {
      const t = ((i / blend) * Math.PI) / 2;
      data[skip + i] = data[skip + i] * Math.sin(t) + data[end + i] * Math.cos(t);
    }
  }
  return { loopStart: skip / rate, loopEnd: end / rate };
}

async function fetchLayer({ file, gain }) {
  const response = await fetch(new URL(`./assets/audio/${file}`, import.meta.url));
  if (!response.ok) throw new Error(`${file}: ${response.status}`);
  // 32 kHz: a minute of stereo is big, and nothing in a background is missed above 16 kHz
  const buffer = await new OfflineAudioContext(2, 1, 32000).decodeAudioData(await response.arrayBuffer());
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  return { buffer, level: gain, ...seamless(channels, buffer.sampleRate) };
}

// reverb of a place: [tail in seconds, how much of each sound goes into it]
const REVERBS = { lounge: [0.4, 0.16], none: [0.12, 0.03], hall: [1.6, 0.2] };

// name -> [seconds, peak level, painter]
const RECIPES = {
  place: [0.2, 0.6, (o, r, n, { piece = 'p' }) => knock(o, r, n, 0, PIECE_PITCH[piece] ?? 420)],
  capture: [0.62, 0.65, (o, r, n, { piece = 'p' }) => {
    [[1, 1], [1.9, 0.6], [3.1, 0.3]].forEach(([ratio, level]) => partial(o, r, 0, 780 * ratio, level, 0.045));
    add(o, r, 0, filter(burst(r, n, 0.003), r, 'highpass', 2000), 0.2);
    knock(o, r, n, 0.07, PIECE_PITCH[piece] ?? 420, 0.8);
    knock(o, r, n, 0.42, 235, 0.22); // the taken piece set down beside the board
  }],
  slap: [0.18, 0.45, (o, r, n) => {
    add(o, r, 0, filter(burst(r, n, 0.012), r, 'bandpass', 1500, 0.8), 2);
    add(o, r, 0.002, filter(burst(r, n, 0.004), r, 'highpass', 3000), 0.8);
    partial(o, r, 0, 190, 0.5, 0.06, { freqEnd: 120 });
  }],
  // a fist: the weight of it, a soft dull smack on top, and next to nothing bright
  punch: [0.22, 0.6, (o, r, n) => {
    partial(o, r, 0, 115, 1, 0.09, { freqEnd: 52 });
    add(o, r, 0, filter(burst(r, n, 0.016), r, 'lowpass', 420), 1.6);
    add(o, r, 0.001, filter(burst(r, n, 0.004), r, 'bandpass', 900, 0.9), 0.35);
  }],
  press: [0.12, 0.45, (o, r, n) => {
    add(o, r, 0, filter(burst(r, n, 0.008), r, 'bandpass', 2800, 2), 2.4);
    partial(o, r, 0, 320, 0.7, 0.025);
    add(o, r, 0.045, filter(burst(r, n, 0.006), r, 'bandpass', 3400, 3), 2.4 * db(-8));
  }],
  check: [0.75, 0.5, (o, r, n) => {
    bell(o, r, n, 0, 587, 0.9, 0.5);
    bell(o, r, n, 0.09, 831, 1, 0.55);
  }],
  topple: [0.45, 0.6, (o, r, n) => {
    knock(o, r, n, 0, 260);
    knock(o, r, n, 0.14, 300, 0.6);
    knock(o, r, n, 0.22, 245, 0.45);
  }],
  mate: [3, 0.75, (o, r, n) => {
    const chord = new Float32Array(o.length);
    for (const [i, note] of [73.42, 110, 146.83, 174.61].entries()) piano(chord, r, n, 0.02 * i, note, 0.45, 3.2);
    add(o, r, 0, filter(chord, r, 'lowpass', (t) => 900 * (200 / 900) ** Math.min(1, t / 2.5)));
    bell(o, r, n, 0.2, 293.66, 0.22, 2.6);
  }],
  tick: [0.02, db(-24), (o, r) => partial(o, r, 0, 1800, 1, 0.012)],
  beep: [0.18, 0.2, (o, r) => partial(o, r, 0, 1100, 1, 0.3, { attack: 0.004 })],
  flag: [0.42, 0.3, (o, r) => {
    partial(o, r, 0, 1100, 1, 1.1, { attack: 0.005 });
    partial(o, r, 0, 2200, 0.25, 0.8, { attack: 0.005 });
  }],
};

export function renderCue(name, rate, options = {}) {
  const [seconds, peak, paint] = RECIPES[name];
  const out = new Float32Array(Math.ceil(seconds * rate));
  paint(out, rate, seeded(name.length * 7919 + (options.piece?.charCodeAt(0) ?? 0)), options);
  let max = 0;
  for (const v of out) max = Math.max(max, Math.abs(v));
  const fade = Math.round(0.004 * rate);
  for (let i = 0; i < out.length; i++) out[i] *= (peak / max) * Math.min(1, (out.length - i) / fade);
  return out;
}

// Peak, time to fall 40 dB below peak, energy-weighted spectral centroid, and the share of
// energy within 3% of the strongest frequency (near 1 for a beep, low for a knock).
export function measure(data, rate) {
  let peak = 0;
  for (const v of data) peak = Math.max(peak, Math.abs(v));
  let first = 0;
  let last = data.length - 1;
  while (first < last && Math.abs(data[first]) < peak * 0.01) first++;
  while (last > first && Math.abs(data[last]) < peak * 0.01) last--;

  let size = 1;
  while (size < data.length) size *= 2;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(data);
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j |= bit;
    if (i < j) [re[i], re[j]] = [re[j], re[i]];
  }
  for (let len = 2; len <= size; len *= 2) {
    const angle = (-2 * Math.PI) / len;
    const wr = Math.cos(angle), wi = Math.sin(angle);
    for (let i = 0; i < size; i += len) {
      let cr = 1, ci = 0;
      for (let a = i, b = i + len / 2; a < i + len / 2; a++, b++) {
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
  let total = 0, weighted = 0, top = 1, topPower = 0;
  const power = new Float64Array(size / 2);
  for (let i = 1; i < size / 2; i++) {
    power[i] = re[i] * re[i] + im[i] * im[i];
    total += power[i];
    weighted += power[i] * ((i * rate) / size);
    if (power[i] > topPower) [top, topPower] = [i, power[i]];
  }
  let near = 0;
  for (let i = Math.floor(top * 0.97); i <= Math.ceil(top * 1.03); i++) near += power[i] ?? 0;
  return {
    peak,
    decay: (last - first) / rate,
    centroid: total ? weighted / total : 0,
    tonality: total ? near / total : 0,
  };
}

// Decodes the recordings ahead of the first gesture (decoding needs no running context).
// A file that is missing or unreadable is left out, so its cue falls back to synthesis.
async function loadSamples(manifest) {
  const loaded = {};
  const Offline = globalThis.OfflineAudioContext ?? globalThis.webkitOfflineAudioContext;
  if (!Offline || !globalThis.fetch) return loaded;
  const decoder = new Offline(1, 1, 48000);
  await Promise.all(Object.entries(manifest).map(async ([cue, files]) => {
    const variants = await Promise.all(files.map(async (file) => {
      try {
        const response = await fetch(new URL(`./assets/audio/${file}`, import.meta.url));
        if (!response.ok) throw new Error(`${response.status}`);
        const buffer = await decoder.decodeAudioData(await response.arrayBuffer());
        const data = buffer.getChannelData(0);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v));
        if (!peak) throw new Error('silent file');
        // lead-in would lag the touch-down; the loop is kept whole so it stays seamless
        const onset = cue === 'ambience' ? 0 : data.findIndex((v) => Math.abs(v) > peak * 0.05);
        return { buffer, offset: Math.max(0, onset / buffer.sampleRate - 0.002), level: (LEVEL[cue] ?? 0.5) / peak };
      } catch (error) {
        console.warn(`sound ${file} not used: ${error.message}`);
        return null;
      }
    }));
    loaded[cue] = variants.filter(Boolean);
  }));
  return loaded;
}

export function createAudio({ context, samples: manifest = SAMPLES, places = PLACES, loadLayer = fetchLayer } = {}) {
  let ctx = null;
  let master, send, room, bed;
  let wanted = places[0].id; // the place to be heard
  let scene = null; // the background loaded now: {id, loops, sources, level}
  let turns = 0;
  let background = true;
  let over = false;
  let away = false;
  let muted = false;
  let recorded = {};
  const ready = loadSamples(manifest).then((loaded) => { recorded = loaded; return loaded; });
  const last = {};
  const cache = new Map();

  function synthesised(name, piece) {
    const key = `${name}:${piece ?? ''}`;
    let buffer = cache.get(key);
    if (!buffer) {
      const data = renderCue(name, ctx.sampleRate, piece ? { piece } : {});
      buffer = ctx.createBuffer(1, data.length, ctx.sampleRate);
      buffer.getChannelData(0).set(data);
      cache.set(key, buffer);
    }
    return buffer;
  }

  function build() {
    const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!context && !Context) return;
    ctx = context ?? new Context({ latencyHint: 'interactive' });
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -8;
    compressor.knee.value = 6;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.002;
    compressor.release.value = 0.2;
    compressor.connect(ctx.destination);
    master = ctx.createGain();
    master.gain.value = muted ? 0 : 0.8;
    master.connect(compressor);

    room = ctx.createConvolver();
    send = ctx.createGain();
    send.connect(room).connect(master);
    acoustics('lounge');
    bed = ctx.createGain(); // everything in the background goes through this one gain
    bed.gain.value = bedLevel();
    bed.connect(master);
  }

  // one room for every sound: a few early reflections, then a soft tail as long as the place has
  let reverb = null;
  function acoustics(name) {
    const [seconds, amount] = REVERBS[name] ?? REVERBS.lounge;
    if (reverb === name) return;
    reverb = name;
    const impulse = ctx.createBuffer(2, Math.round(seconds * ctx.sampleRate), ctx.sampleRate);
    const random = seeded(11);
    for (let c = 0; c < 2; c++) {
      const data = impulse.getChannelData(c);
      for (let i = 0; i < data.length; i++) data[i] = (random() * 2 - 1) * 0.35 * Math.exp((-6.9 * i) / data.length);
      filter(data, ctx.sampleRate, 'lowpass', 3500);
      [[0.007, 0.6], [0.013, 0.45], [0.021, 0.3], [0.031, 0.22]].forEach(([at, gain], k) => {
        data[Math.round((at + c * 0.0017 * (k + 1)) * ctx.sampleRate)] += gain;
      });
    }
    room.buffer = impulse;
    send.gain.value = amount;
  }

  function ramp(param, value, seconds) {
    const t = ctx.currentTime;
    param.cancelScheduledValues(t);
    param.setValueAtTime(param.value, t);
    param.linearRampToValueAtTime(value, t + seconds);
  }
  const bedLevel = () => (!background || away ? 0 : over ? db(-6) : 1);
  const settle = (seconds) => { if (bed) ramp(bed.gain, bedLevel(), seconds); };

  function startLoops(fade) {
    scene.level = ctx.createGain();
    scene.level.connect(bed);
    if (fade) {
      scene.level.gain.value = 0;
      ramp(scene.level.gain, 1, fade);
    }
    scene.sources = scene.loops.map((loop) => {
      const source = ctx.createBufferSource();
      source.buffer = loop.buffer;
      source.loop = true;
      if (loop.loopEnd) Object.assign(source, { loopStart: loop.loopStart, loopEnd: loop.loopEnd });
      const gain = ctx.createGain();
      gain.gain.value = loop.level;
      source.connect(gain).connect(scene.level);
      source.start(0, loop.loopStart ?? 0);
      return source;
    });
  }
  function stopLoops(after) {
    for (const source of scene.sources) source.stop(ctx.currentTime + after);
    scene.sources = [];
  }

  // the fire comes with the other recordings, at its own level under the knocks
  async function load(layer) {
    if (layer.file !== manifest.ambience?.[0]) return loadLayer(layer);
    const fire = (await ready).ambience?.[0];
    return fire && { buffer: fire.buffer, level: fire.level * layer.gain };
  }

  // Brings in the wanted place's background; the latest call wins. A layer that will not load is
  // left out and tried again the next time the place is chosen.
  async function change() {
    const turn = ++turns;
    const place = places.find((p) => p.id === wanted) ?? places[0];
    // the same place again is only worth loading if a layer of it is missing
    if (!ctx || (scene?.id === place.id && scene.loops.length === place.sound.layers.length)) return;
    const loops = (await Promise.all(place.sound.layers.map((layer) => load(layer).catch(() => null)))).filter(Boolean);
    if (turn !== turns || (scene?.id === place.id && loops.length <= scene.loops.length)) return;
    const first = !scene;
    if (scene?.sources.length) {
      ramp(scene.level.gain, 0, 1.5);
      stopLoops(1.5);
    }
    scene = { id: place.id, loops, sources: [] };
    acoustics(place.sound.reverb);
    if (!away) startLoops(first ? 0 : 1.5);
  }

  function play(cue, { piece, delay = 0, gain = 1, rate = 1, pan = 0, eq = [], fade } = {}) {
    if (!ctx || muted) return;
    const source = ctx.createBufferSource();
    const level = ctx.createGain();
    const variants = recorded[cue];
    let offset = 0;
    let body = 0;
    if (variants?.length) {
      last[cue] = pickVariant(variants.length, last[cue] ?? -1);
      const variant = variants[last[cue]];
      const voice = VOICING[piece];
      source.buffer = variant.buffer;
      offset = variant.offset;
      level.gain.value = gain * variant.level * (voice?.gain ?? 1);
      source.playbackRate.value = rate * (voice?.rate ?? 1);
      body = voice?.body ?? 0;
    } else {
      source.buffer = synthesised(cue, piece); // already pitched and weighted per piece
      level.gain.value = gain * (VOICING[piece]?.gain ?? 1);
      source.playbackRate.value = rate;
    }
    let node = source;
    if (body) {
      const shelf = ctx.createBiquadFilter();
      shelf.type = 'lowshelf';
      shelf.frequency.value = 220;
      shelf.gain.value = body;
      node = node.connect(shelf);
    }
    for (const [type, frequency, gainDb = 0] of eq) {
      const band = ctx.createBiquadFilter();
      band.type = type;
      band.frequency.value = frequency;
      band.gain.value = gainDb;
      node = node.connect(band);
    }
    node = node.connect(level);
    // damp a long ring: hold, then let it die away
    if (fade) level.gain.setTargetAtTime(0, ctx.currentTime + delay + fade[0], fade[1]);
    if (ctx.createStereoPanner) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = pan;
      node = node.connect(panner);
    }
    node.connect(master);
    node.connect(send);
    source.start(ctx.currentTime + delay, offset);
  }

  // Wood never sounds twice the same: pitch +-2%, level +-1.5 dB.
  const vary = () => ({ rate: 1 + (Math.random() * 2 - 1) * 0.02, gain: db((Math.random() * 2 - 1) * 1.5) });
  const tap = (piece, delay, gain = 1) => {
    const voice = vary();
    play('place', { piece, delay, rate: voice.rate, gain: voice.gain * gain });
  };

  return {
    ready,
    unlock() {
      if (!ctx) {
        build();
        // the background starts with the first gesture; without the recording, the synth mate
        // tone is rendered ahead so the king does not fall in a stutter
        if (ctx) {
          change();
          ready.then((loaded) => {
            if (!context && !loaded.mate?.length) setTimeout(() => synthesised('mate'), 300);
          });
        }
      }
      if (ctx && !context && ctx.state !== 'running') ctx.resume().catch(() => {});
    },
    setPlace(id) {
      wanted = id;
      change();
    },
    get background() { return background; },
    set background(on) {
      background = !!on;
      settle(0.3);
    },
    // the game has ended: the background steps back
    gameOver(on) {
      over = !!on;
      settle(0.5);
    },
    // a hidden page: fade out and stop the loops, but leave the context running so an online
    // move or "opponent seated" still sounds
    set away(hidden) {
      if (away === !!hidden) return;
      away = !!hidden;
      settle(away ? 0.5 : 1);
      if (!scene) return;
      if (away) stopLoops(0.5);
      else startLoops(0);
    },
    get scape() { return { place: scene?.id, level: bed?.gain.value }; },
    contact({ kind, piece, position, fast, voice, soft } = {}) {
      // distant knocks belong to the hall's side tables (milestone 3): never play one full size
      if (kind === 'distant') return;
      const type = String(piece?.type ?? piece ?? 'p').toLowerCase();
      const pan = Math.max(-0.6, Math.min(0.6, (position?.x ?? 0) * 1.2));
      const { rate, gain: varied } = vary();
      const gain = varied * (soft ? 0.4 : fast ? 1.15 : 1); // blitz hands put pieces down harder
      const say = (cue, opts) => { if (recorded[cue]?.length) play(cue, { pan, rate, ...opts }); }; // never quite the same twice
      if (kind === 'slap' || kind === 'punch') {
        play(kind, { rate, gain, pan });
        say(`aah-${voice}`, { delay: 0.13, gain: varied * (kind === 'punch' ? 1.25 : 1) }); // a punch draws a little more
        return;
      }
      // a refused handshake: the hand is brushed aside with a "huh"; `huh` alone when nothing is swatted
      if (kind === 'swat') play('slap', { rate, gain: gain * 0.3, pan });
      if (kind === 'swat' || kind === 'huh') return say(`huh-${voice}`, { gain: varied });
      const man = type in VOICING ? type : 'p';
      if (kind === 'press' || kind === 'topple') return play(kind, { rate, gain, pan });
      if (kind !== 'capture') return play('place', { piece: man, rate, gain, pan });
      play('capture', { rate, gain, pan });
      // the recording is the clack of wood on wood; the synth cue already has what follows
      if (!recorded.capture?.length) return;
      play('place', { piece: man, rate, gain: gain * 0.8, pan, delay: 0.07 }); // the piece set down
      play('place', { piece: 'b', rate, gain: gain * 0.25, pan, delay: 0.42 }); // the taken one put aside
    },
    // after the knock of the checking piece
    check() {
      if (!recorded.check?.length) return play('check', { delay: 0.12 });
      // at this rate the bell's loudest partial sits near 3.2 kHz: pulled down, and the two
      // lower partials brought up, it warms to brass; the gain makes up what the cut takes
      play('check', { delay: 0.12, rate: 0.48, gain: 2.4, eq: [['peaking', 3240, -16], ['peaking', 1740, 10], ['peaking', 628, 14], ['lowpass', 4200]], fade: [0.25, 0.16] });
    },
    // the king falls, then the chord, doubled an octave down for weight
    mate() {
      play('topple', vary());
      play('mate', { delay: 0.3 });
      if (recorded.mate?.length) play('mate', { delay: 0.3, rate: 0.5, gain: 0.45 });
    },
    low: (seconds) => { if (seconds === 30) play('beep'); },
    tick: (urgent) => play('tick', { gain: urgent ? 1 : db(-14) }),
    flag: () => play('flag'),
    seated: () => { tap('b', 0, 0.8); tap('n', 0.17, 0.8); },
    // a draw, a resignation or a flag: two pieces set down
    end() {
      tap('r', 0.25, 0.8);
      tap('k', 0.5, 0.65);
    },
    get muted() { return muted; },
    set muted(value) {
      muted = !!value;
      if (master) master.gain.value = muted ? 0 : 0.8;
    },
  };
}
