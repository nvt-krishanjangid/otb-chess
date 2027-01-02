// The places and people the game offers (docs/design-places.md, Amendment 8). Plain data and no
// imports, so the page, the protocol and Node tests all read the same ids.
//
// Signatures the view keeps (scene.js):
//   createView(canvas, { place, people: { near, far }, ... })   saved ids load directly; unknown ids mean the defaults
//   view.setPlace(id, onProgress?) -> Promise<shownId>          latest call wins; a failure resolves with what is still shown
//   view.antic(side, 'slap') -> boolean                         side 'w'|'b' strikes the other; false when the view refuses
//   view.onContact({ kind: 'slap', side, position })            side is the striker
// Paths are relative to the app root.
//
// Angles are degrees. A light's azimuth is measured at the table from straight ahead of the near
// player (toward the opponent), positive to that player's right.

export const DEFAULT_PLACE = 'living';

export const PLACES = [
  {
    id: 'living',
    name: 'Living room',
    thumb: 'assets/places/living-thumb.jpg',
    photo: 'assets/room.jpg',
    light: 'assets/env.hdr',
    // how the photograph wraps the table: turn, capture height, floor radius, and offset toward the near seat
    yaw: -2.3,
    height: 1.35,
    radius: 8,
    z: 0.45,
    exposure: 0.92,
    grade: { tint: [0.62, 0.55, 0.48], contrast: 1.2, saturation: 1.05 },
    env: 0.62,
    key: { azimuth: -117.149729, elevation: 46.594271, distance: 1.913374, color: 0xffd2a0, intensity: 17, softness: 3.5, angle: 30, penumbra: 0.75, decay: 2 },
    rim: { color: 0xffb870, intensity: 7 },
    soft: { color: 0xf2e8da, intensity: 4 },
    face: { color: 0xffe0c0, intensity: 8 },
    floorShadow: 0.34,
    gloss: 1,
    props: ['books', 'sheet', 'pencil'],
    sideGames: false,
    sound: { layers: [{ file: 'fire-loop.wav', gain: 1 }], reverb: 'lounge' },
  },
  {
    id: 'park',
    name: 'Park',
    thumb: 'assets/places/park-thumb.jpg',
    photo: 'assets/places/park.jpg',
    photoLow: 'assets/places/park.low.jpg',
    light: 'assets/places/park.hdr',
    // prep.py: straight ahead is 0.87 of the photo's width; its sun stands at azimuth -99.2, 12 degrees up
    yaw: -2.3876,
    height: 1.5,
    radius: 12,
    z: 0.45,
    exposure: 0.92,
    grade: { tint: [0.9, 0.9, 0.92], contrast: 1.1, saturation: 0.95 },
    env: 0.7,
    // the key light is the sun: far off, so its rays are all but parallel; raised from 12 degrees so
    // that the shadows do not lie across the board
    key: { azimuth: -99.2, elevation: 28, distance: 12, color: 0xffedbe, intensity: 4.2, softness: 1.2, angle: 10.4, penumbra: 0.15, decay: 0 },
    rim: { color: 0xffe2a8, intensity: 5 },
    soft: { color: 0xcfe0ff, intensity: 5 },
    face: { color: 0xfff0dc, intensity: 6 },
    floorShadow: 0.42,
    gloss: 0.45,
    props: [],
    sideGames: false,
    // decoded as recorded; the UI mixes, levels in docs/design-places.md 4.1
    sound: { layers: [{ file: 'park-birds.m4a', gain: 1 }, { file: 'park-air.m4a', gain: 1 }], reverb: 'none' },
  },
];

export const DEFAULT_PEOPLE = { near: 'dark_suit', far: 'tweed_jacket' };

// `file` names assets/<file>.glb and .low.glb. `voice` picks the recorded "aah" and "huh". `face` nudges the
// face bones into a calm expression (metres; lid in radians), `rest` is where the hands lie, and `cut` is
// how far down from each shoulder the arm starts in that person's own eyes (metres, default 0.1).
const WOMAN = { lips: 0.0021, smile: 0.0017, brow: 0.0007, lid: 0.06 };
const MAN = { lips: 0.0028, smile: 0.0003, lid: 0.045 };
const REST = { x: 0.215, z: 0.458 };

export const PEOPLE = [
  { id: 'dark_suit', name: 'Dark suit', file: 'f', voice: 'f', thumb: 'assets/people/dark_suit.jpg', sleeves: 'long', hair: 'fuzz',
    face: WOMAN, rest: REST, glint: 1.4, skin: { lift: 0.7, shade: 0.55 }, photo: false },
  { id: 'teal_top', name: 'Teal T-shirt', file: 'teal_top', voice: 'f', thumb: 'assets/people/teal_top.jpg', sleeves: 'bare', hair: 'solid',
    face: WOMAN, rest: REST, glint: 1.4, skin: { lift: 1.0, roughness: 0.85, specular: 0.75, matte: true, shade: 0.55 }, photo: false },
  { id: 'grey_blouse', name: 'Grey blouse', file: 'grey_blouse', voice: 'f', thumb: 'assets/people/grey_blouse.jpg', sleeves: 'long', hair: 'solid',
    face: { ...WOMAN, lips: 0.0032, smile: 0.002 }, rest: REST, glint: 1.4, skin: { lift: 1.0, roughness: 0.85, specular: 0.75, matte: true, shade: 0.55 }, photo: false },
  { id: 'brown_knit', name: 'Brown knit', file: 'brown_knit', voice: 'f', thumb: 'assets/people/brown_knit.jpg', sleeves: 'long', hair: 'solid fuzz',
    face: WOMAN, rest: REST, glint: 1.4, skin: { lift: 1.0, roughness: 0.85, specular: 0.75, matte: true, shade: 0.55 }, photo: false },
  { id: 'tweed_jacket', name: 'Tweed jacket', file: 'm', voice: 'm', thumb: 'assets/people/tweed_jacket.jpg', sleeves: 'long', hair: 'cards',
    face: MAN, rest: REST, glint: 1.4, skin: { lift: 1.4, grey: 0.88, tint: [0.97, 0.95, 0.89], roughness: 0.85, specular: 0.75, shade: 0.55 }, cut: 0.2, photo: false },
  { id: 'blue_shirt', name: 'Blue shirt', file: 'blue_shirt', voice: 'm', thumb: 'assets/people/blue_shirt.jpg', sleeves: 'bare', hair: 'solid',
    face: MAN, rest: REST, glint: 1.4, skin: { lift: 1.0, roughness: 0.85, specular: 0.75, matte: true, shade: 0.55 }, cut: 0.2, photo: false },
  { id: 'denim', name: 'Denim jacket', file: 'denim', voice: 'm', thumb: 'assets/people/denim.jpg', sleeves: 'long', hair: 'cards',
    face: { ...MAN, lips: 0.0036 }, rest: REST, glint: 1.4, skin: { lift: 1.0, roughness: 0.85, specular: 0.75, matte: true, shade: 0.55 }, cut: 0.2, photo: false },
  { id: 'hoodie', name: 'Hoodie', file: 'hoodie', voice: 'm', thumb: 'assets/people/hoodie.jpg', sleeves: 'long', hair: 'cards',
    face: MAN, rest: REST, glint: 1.4, skin: { lift: 1.0, roughness: 0.85, specular: 0.75, matte: true, shade: 0.55 }, cut: 0.2, photo: false },
];
