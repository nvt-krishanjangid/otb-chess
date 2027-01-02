// Boot, input, HUD and the frame loop. Rules and clocks live in game.js / protocol.js,
// pictures in scene.js; this file only turns people's actions into act(side, action).
import { createAntics } from './antics.js';
import { createAudio } from './audio.js';
import { DEFAULT_PEOPLE, DEFAULT_PLACE, PEOPLE, PLACES } from './catalog.js';
import { positionAt } from './history.js';
import { createGame } from './game.js';
import { createControls, destinations } from './input.js';
import { idFrom } from './net.js';

const $ = (id) => document.getElementById(id);
const canvas = $('table');
const local = ['127.0.0.1', 'localhost'].includes(location.hostname); // test-only doors open here only
const fake = local && new URLSearchParams(location.search).get('view') === 'fake';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const audio = createAudio();
const now = () => performance.now();

const NAMES = { w: 'White', b: 'Black' };
const PIECES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const TITLE = document.title;
const IP_NOTICE = $('ip-note').textContent;
const other = (side) => (side === 'w' ? 'b' : 'w');
const letter = (piece) => String(piece?.type ?? piece ?? '').toLowerCase();
const controls = createControls();
const showStart = () => {
  const { board, captured } = createGame({ minutes: 5, inc: 0, now: now() }).state(now());
  view.reset({ board, captured, human: 'w' });
};

// ---- storage and preferences

const PREFS = 'otb-prefs';
const SAVE = 'otb-game';
// a lobby joined over a waiting game: kept apart, so a refresh returns to it and that game survives
const LOBBY = 'otb-lobby';
function read(storage, key) {
  try { return JSON.parse(window[storage].getItem(key)); } catch { return null; }
}
function write(storage, key, value) {
  try {
    if (value == null) window[storage].removeItem(key);
    else window[storage].setItem(key, JSON.stringify(value));
  } catch { /* private mode or full: the game still plays */ }
}

const prefs = { opponent: 'bot', side: 'w', minutes: '5', inc: '0', sound: true, autoPress: true, turn: true, spectator: false, place: DEFAULT_PLACE, antics: true, background: true, near: DEFAULT_PEOPLE.near, far: DEFAULT_PEOPLE.far, ...read('localStorage', PREFS) };
const savePrefs = () => write('localStorage', PREFS, prefs);
const linked = idFrom(location.hash);
const lobbySave = read('sessionStorage', LOBBY);
const saved = lobbySave && (!linked || linked === lobbySave.gameId) ? lobbySave : read('sessionStorage', SAVE);
const online = saved?.v === 1 && (saved.mode === 'host' || saved.mode === 'guest');

const placeId = (id) => (PLACES.some((place) => place.id === id) ? id : DEFAULT_PLACE);
// online games stay in the living room for now
const chosenPlace = () => (prefs.opponent === 'link' ? DEFAULT_PLACE : placeId(prefs.place));
// what the table shows first: the room of the game that is waiting, else the saved choice
let bootPlace = online || linked ? DEFAULT_PLACE : saved?.v === 1 ? placeId(saved.place) : chosenPlace();
audio.setPlace(bootPlace);

const SEATS = ['near', 'far'];
// an id that is nobody's (a stale or edited save) means today's person for that seat
const pairOf = (ids) => Object.fromEntries(SEATS.map((seat) => [seat, PEOPLE.some((person) => person.id === ids?.[seat]) ? ids[seat] : DEFAULT_PEOPLE[seat]]));
const samePair = (a, b) => SEATS.every((seat) => a?.[seat] === b?.[seat]);
// online the other seat is whoever joins, so only my own face is a choice; this stands there until then
const defaultFar = (near) => (near === DEFAULT_PEOPLE.far ? DEFAULT_PEOPLE.near : DEFAULT_PEOPLE.far);
const chosenPeople = () => {
  const pair = pairOf(prefs);
  return prefs.opponent === 'link' ? { near: pair.near, far: defaultFar(pair.near) } : pair;
};
// whoever follows a link and has picked nobody sits down as somebody other than the usual host
const picked = () => prefs.picked || prefs.near !== DEFAULT_PEOPLE.near;
const joinFace = () => (picked() ? pairOf(prefs).near : DEFAULT_PEOPLE.far);
let bootPeople = online || linked ? DEFAULT_PEOPLE : saved?.v === 1 ? pairOf(saved.people) : chosenPeople();

// ---- small DOM helpers

function text(el, value) {
  if (el.textContent !== value) el.textContent = value;
}
function set(el, property, value) {
  if (el[property] !== value) el[property] = value;
}
function announce(id, message) {
  const el = $(id);
  el.textContent = el.textContent === message ? `${message} ` : message;
}
const say = (message) => announce('say', message);
const shout = (message) => announce('shout', message);
const focusTable = () => canvas.focus({ preventScroll: true });

function button(label, run, primary) {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = label;
  if (primary) el.className = 'primary';
  el.onclick = () => { audio.unlock(); run(el); };
  return el;
}

// One card for resume, the challenge lobby and the failure screens. It is rebuilt only when
// its content changes, so focus is not stolen by status updates.
let cardKey = null;
function card(key, { title, body = '', link, note = '', actions = [] }) {
  if (cardKey === key) return;
  cardKey = key;
  $('setup').hidden = true;
  text($('card-title'), title);
  text($('card-text'), body);
  text($('card-note'), note);
  $('card-link').hidden = !link;
  $('card-face').hidden = true;
  $('link').value = link ?? '';
  $('card-actions').replaceChildren(...actions.map(([label, run, primary]) => button(label, run, primary)));
  $('card').hidden = false;
  ($('card-actions').querySelector('.primary') ?? $('card-title')).focus({ preventScroll: true });
}
function hideCard() {
  cardKey = null;
  $('card').hidden = true;
}

let noticeKey = '';
function notice(message, actions = []) {
  const key = message ? `${message}|${actions.map(([label]) => label)}` : '';
  if (key === noticeKey) return;
  noticeKey = key;
  const el = $('notice');
  const hadFocus = el.contains(document.activeElement);
  el.hidden = !message;
  text($('notice-text'), message ?? '');
  el.querySelector('.row').replaceChildren(...actions.map(([label, run, primary]) => button(label, () => { run(); focusTable(); }, primary)));
  if (message) shout(message);
  else if (hadFocus) focusTable();
}

// ---- the 3D view, the sounds and the engine: all ready before a game can start

let view = null;
let viewFailed = false;
let soundReady = false;
let engineReady = false;
let viewProgress = 0;
let S = null; // the running session
// Raised by whatever the player does next (see dispose). Anything that waits and then changes the
// table takes the number first and drops out if it has moved.
let intent = 0;

function readiness() {
  const needEngine = prefs.opponent === 'bot';
  const loads = [placeLoad, peopleLoad].filter(Boolean);
  const ready = !!view && !loads.length && soundReady && (!needEngine || engineReady);
  const fraction = loads.length ? Math.min(...loads.map((load) => load.fraction)) : viewProgress * 0.8 + (soundReady ? 0.1 : 0) + (engineReady || !needEngine ? 0.1 : 0);
  $('progress').value = fraction;
  $('progress').hidden = ready;
  $('start').disabled = !ready;
  text($('start'), ready ? (prefs.opponent === 'link' ? 'Create link' : 'Start game') : `Setting the table ${Math.round(fraction * 100)}%`);
  // one key starts a game, unless the player is already somewhere else on the page
  if (ready && !$('setup').hidden && document.activeElement === document.body) $('start').focus({ preventScroll: true });
}

function fatal(key, title, body) {
  viewFailed = true;
  card(key, { title, body, actions: [['Retry', () => location.reload(), true]] });
}

function onContact(hit) {
  // the checkmate sound is the king falling, so it starts when the view lays him down
  if (hit.kind === 'topple' && S?.mated) return audio.mate();
  const x = hit.position?.x ?? 0;
  const struck = hit.kind === 'slap' || hit.kind === 'punch'; // hit.side is the striker
  // online a strike is not the striker's to hold back, so it is heard while looking back too
  if (struck && !(S?.atTable && !S.over && !S.paused && (!S.look || S.online) && !document.hidden)) return;
  // a swat brushes an offered hand away: hit.side is the one refusing, heard once a refusal
  const swat = hit.kind === 'swat';
  if (swat) {
    if (!(S?.atTable && !S.over && !S.paused && !S.look && !document.hidden && S.refusal === hit.side)) return;
    S.refusal = null;
    say(`${playerName(hit.side)} brushed the hand away`);
  }
  if (struck) say(`${playerName(hit.side)} landed a ${hit.kind}`);
  const voice = struck || swat ? personOf(swat ? hit.side : other(hit.side))?.voice : undefined;
  audio.contact({ ...hit, voice, fast: S?.fast, position: { x: S?.viewSide === 'b' ? -x : x } });
}

audio.ready.then(() => { soundReady = true; readiness(); });

const viewReady = (async () => {
  if (!fake && !document.createElement('canvas').getContext('webgl2')) {
    fatal('webgl', '3D graphics are not available', 'This game draws a 3D room and this browser cannot (WebGL 2 is off or unsupported). Turn on hardware acceleration, or open the page in a current Chrome, Edge, Firefox or Safari.');
    return false;
  }
  try {
    const { default: createView } = await import(fake ? './tools/fake-view.js' : './scene.js');
    const create = (people) => createView(canvas, {
      reducedMotion,
      place: bootPlace,
      people,
      onProgress: (fraction) => { viewProgress = fraction; readiness(); },
    });
    // unlike a place, a person who will not load stops the view being made: set the table with today's two
    view = await create(bootPeople).catch((error) => {
      if (samePair(bootPeople, DEFAULT_PEOPLE)) throw error;
      console.warn(error);
      return create(DEFAULT_PEOPLE);
    });
  } catch (error) {
    console.error(error);
    fatal('assets', 'The table could not be set up', 'Part of the room did not load. Check your connection and try again.');
    return false;
  }
  view.onContact = onContact;
  // test hook, on a local server only
  if (local) {
    window.otb = { view, audio, get bot() { return botReady; }, get session() { return S; }, get state() { return S && state(); } };
  }
  showStart();
  viewProgress = 1;
  showPlace(bootPlace); // tells which place is really shown, should the saved one not have loaded
  showPeople(bootPeople); // and who
  readiness();
  requestAnimationFrame(frame);
  return true;
})();

// ---- the place: chosen before a game, never changed during one

let placeShown = null;
let placeLoad = null; // {id, fraction}
let placeFailed = null;
// silence, not total time: the photograph reports no bytes, so this has to outlast it on a slow line
const STALL_MS = 60_000;

// One load to its end, or given up after a minute of silence: `drop` makes the view let go of it and
// says what is still shown; `progress` answers whether this load is still the one wanted.
function patiently(load, drop, progress) {
  let stall, giveUp;
  const stalled = new Promise((done) => { giveUp = done; });
  const patience = () => {
    clearTimeout(stall);
    stall = setTimeout(() => giveUp(drop()), STALL_MS);
  };
  patience();
  return Promise.race([load((fraction) => { if (progress(fraction)) patience(); }), stalled]).finally(() => clearTimeout(stall));
}

for (const { id, name, thumb } of PLACES) {
  const tile = document.createElement('label');
  const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'place', value: id, checked: id === DEFAULT_PLACE });
  const picture = Object.assign(document.createElement('img'), { alt: '', width: 160, height: 90 });
  picture.onerror = () => picture.remove(); // the name still says where
  picture.src = thumb;
  const face = document.createElement('span');
  face.append(picture, name, document.createElement('small'));
  tile.append(input, face);
  $('places').append(tile);
}

function paintPlaces() {
  for (const tile of $('places').children) {
    const id = tile.firstElementChild.value;
    const state = placeLoad?.id === id ? `Loading ${Math.round(placeLoad.fraction * 100)}%` : placeFailed === id ? 'Did not load, tap to retry' : '';
    text(tile.querySelector('small'), state);
  }
}

// The latest call wins; a place that will not load leaves the one before it, and a game can start.
// A failed place stays the player's choice and is tried again when its tile is tapped.
const fellBack = (id) => id === placeFailed && placeLoad?.id !== id; // and is not being tried again
const setupPlace = () => (fellBack(chosenPlace()) ? placeShown : chosenPlace());
function showPlace(id) {
  if (!view) bootPlace = id; // asked for while the room is still loading
  if (!view || (id === placeShown && !placeLoad)) return Promise.resolve();
  const call = (placeLoad = { id, fraction: 0 });
  paintPlaces();
  readiness();
  return patiently(
    (progress) => view.setPlace(id, progress),
    () => {
      // asking for the place on screen makes the view drop the load it was waiting for
      if (placeLoad === call) view.setPlace(placeShown ?? DEFAULT_PLACE);
      return placeShown ?? DEFAULT_PLACE;
    },
    (fraction) => {
      if (placeLoad !== call) return false;
      call.fraction = fraction;
      paintPlaces();
      readiness();
      return true;
    },
  ).then((shown) => {
    if (placeLoad !== call) return;
    placeLoad = null;
    placeShown = shown;
    placeFailed = shown === id ? null : id;
    if (placeFailed) say(`${PLACES.find((place) => place.id === id).name} did not load`);
    audio.setPlace(shown);
    syncRadios();
    paintPlaces();
    readiness();
  });
}

// ---- the people at the table: chosen like the place, and shown live behind the setup card

let peopleShown = null; // {near, far} at the table
let peopleLoad = null; // {people, fraction, done}
const peopleFailed = {}; // seat -> the id that would not load there
const fellOut = (seat, id) => peopleFailed[seat] === id && peopleLoad?.people[seat] !== id;
// what the setup screen asks for: a choice that would not load is left alone until it is tapped again
const setupPeople = () => {
  const chosen = chosenPeople();
  return Object.fromEntries(SEATS.map((seat) => [seat, fellOut(seat, chosen[seat]) ? peopleShown[seat] : chosen[seat]]));
};
const faces = (seat) => $(`field-${seat}`).querySelector('.faces');

function addFaces(row, group, chosen) {
  for (const { id, name, thumb } of PEOPLE) {
    const tile = document.createElement('label');
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: group, value: id, checked: id === chosen });
    const picture = Object.assign(document.createElement('img'), { alt: '', width: 56, height: 56 });
    picture.onerror = () => picture.remove(); // the name still says who
    picture.src = thumb;
    const face = document.createElement('span');
    face.append(picture, name, document.createElement('small'));
    tile.append(input, face);
    row.append(tile);
  }
}
for (const seat of SEATS) addFaces(faces(seat), seat, DEFAULT_PEOPLE[seat]);
// the invitation has its own row: the guest says who they are before joining
addFaces($('card-face').querySelector('.faces'), 'join', DEFAULT_PEOPLE.far);
function chooseJoinFace({ target }) {
  if (target.name !== 'join') return;
  prefs.near = target.value;
  prefs.picked = true;
  savePrefs();
  showPeople({ near: target.value, far: defaultFar(target.value) });
}
$('card-face').addEventListener('change', chooseJoinFace);
$('card-face').addEventListener('click', chooseJoinFace); // tapping the one already lit is a choice too

function paintPeople() {
  for (const seat of SEATS) {
    for (const tile of faces(seat).children) {
      const id = tile.firstElementChild.value;
      const loading = peopleLoad?.people[seat] === id && peopleShown?.[seat] !== id;
      text(tile.querySelector('small'), loading ? `${Math.round(peopleLoad.fraction * 100)}%` : peopleFailed[seat] === id ? 'Did not load' : '');
    }
  }
}

// the latest call wins; a person who will not load leaves the one before, and a game can start
function showPeople(people) {
  if (!view) bootPeople = people;
  if (!view || (!peopleLoad && samePair(people, peopleShown))) return Promise.resolve();
  if (peopleLoad && samePair(people, peopleLoad.people)) return peopleLoad.done;
  const call = (peopleLoad = { people, fraction: 0 });
  const kept = () => peopleShown ?? DEFAULT_PEOPLE;
  paintPeople();
  readiness();
  call.done = patiently(
    (progress) => view.setPeople(people, progress),
    () => {
      if (peopleLoad === call) view.setPeople(kept());
      return kept();
    },
    (fraction) => {
      if (peopleLoad !== call) return false;
      call.fraction = fraction;
      paintPeople();
      readiness();
      return true;
    },
  ).then((shown) => {
    if (peopleLoad !== call) return;
    peopleLoad = null;
    peopleShown = shown;
    for (const seat of SEATS) peopleFailed[seat] = shown[seat] === people[seat] ? null : people[seat];
    for (const id of new Set(Object.values(peopleFailed).filter(Boolean))) say(`${PEOPLE.find((person) => person.id === id).name} did not load`);
    syncRadios();
    paintPeople();
    readiness();
  });
  return call.done;
}

// ---- play-fighting: rules in antics.js, never in the way of a chess action

const nearSide = () => (S.mode === 'two' ? 'w' : S.seat);
// who is really in the seat: a face still on its way, or one that would not load, is not there yet
const personOf = (side) => {
  const at = peopleShown ?? S.people;
  return PEOPLE.find((person) => person.id === (side === nearSide() ? at.near : at.far));
};

// what antics.js wants to know about the one who would strike
function anticCtx(side) {
  const st = state();
  const peer = S.online ? S.net.status().peerLook : null;
  return {
    live: !S.over && !S.paused && !S.look && !!actor(st) && connected(),
    held: !!S.hand || S.busy[side] > 0 || (actor(st) === side && !!(controls.selected || S.promotion)),
    pressing: S.auto?.side === side,
    on: prefs.antics,
    peerOn: !!(peer?.antics && peer.who),
    photo: !['w', 'b'].every((who) => personOf(who)?.photo === false),
    clockMs: st.clock[side],
    running: st.clock.running,
    mode: S.mode,
    side: S.mode === 'bot' ? other(S.seat) : undefined,
  };
}

function strike(side, kind = 'slap') {
  const ctx = anticCtx(side);
  if (!S.antics.may(side, ctx).ok) return;
  // online the host rules on it, and both screens play what it announces
  if (S.online) return void S.net.antic(kind);
  if (!view.antic(side, kind)) return;
  S.antics.strike(side, kind, ctx);
  S.dirty = true;
}
// A strike the host announced. A hand still busy on this screen gets a moment to come free, then the
// strike is let go; nothing is kept for later.
function showStrike(side, kind) {
  // the host has judged it: this only starts the cooldown on the buttons here
  S.antics.strike(side, kind, { live: true, on: true, peerOn: true, photo: false, mode: S.mode });
  const session = S;
  const { round } = S;
  const until = now() + 1500;
  const attempt = () => {
    if (session !== S || S.round !== round || S.over || !connected()) return;
    if (!view.antic(side, kind) && now() < until) setTimeout(attempt, 100);
  };
  attempt();
  S.dirty = true;
}
// The other player's face, as told over the link. It loads beside the game: nothing waits for it.
function onLook() {
  const theirs = S.net.status().peerLook;
  let { near } = S.people;
  if (S.freshFace && theirs) {
    S.freshFace = false;
    // a guest who picked nobody does not sit down as the host's twin
    if (theirs.who === near && state().phase === 'setup') {
      near = defaultFar(near);
      S.net.setLook({ who: near });
    }
  }
  S.people = { near, far: theirs?.who ?? defaultFar(near) };
  showPeople(S.people);
  S.dirty = true;
}
// the buttons, S and P act for the person whose eyes the player sees through
const myStrike = (kind) => { if (S?.atTable) strike(S.viewSide, kind); };

function botAntics() {
  if (S.mode !== 'bot' || S.botStrike) return;
  const session = S;
  const bot = other(S.seat);
  const idea = S.antics.botIdea(anticCtx(bot));
  if (!idea) return;
  S.botStrike = setTimeout(() => {
    if (session !== S) return;
    S.botStrike = null;
    strike(bot, idea.kind); // the rules are asked again: a move since then stops it
  }, idea.delay);
}

// ---- the offered hand
// The offer can stay open in the rules after the hand is taken back (the offerer moved on), so the hand
// that is out (S.hand) is kept apart from the offer.

function offerHand() {
  if (!S?.atTable || S.hand || S.paused || S.look || S.over || !view.offerHand) return;
  const side = state().offer;
  if (!side) return;
  S.hand = side;
  S.net?.handOut(true);
  view.offerHand(side);
}
// 'accept', 'decline' or, however else the offer ends, 'lapse'
function dropHand(how = 'lapse') {
  if (!S?.hand) return;
  S.hand = null;
  S.net?.handOut(false);
  // over a link both screens must show the same refusal, so their setting counts too
  const theirs = !S.online || !!S.net.status().peerLook?.antics;
  return view.answerHand?.(how, { swat: prefs.antics && theirs && !reducedMotion }); // ms until a swat lands
}

// ---- reading the session

const state = () => (S.online ? S.net : S.game).state(now());
// the frame loop reads this copy; it is refreshed on every event and a few times a second
function refresh() {
  if (!S?.atTable) return;
  S.snap = state();
  S.at = now();
  S.dirty = true;
  // since when a move has waited for its clock press
  const unpressed = S.snap.phase === 'press' ? S.snap.history.length : null;
  if (unpressed !== S.unpressed) Object.assign(S, { unpressed, unpressedAt: S.at });
}
const boardKey = (st) => st.board.map((p) => p.square + p.color + p.type).join();
const actor = (st) => (st.phase === 'think' || st.phase === 'press' ? st.clock.running ?? st.side : null);
const mine = (side) => !!side && (S.mode === 'two' || side === S.seat);
const connected = () => !S.online || S.stage === 'live' || S.stage === 'over';
const myActor = (st) => (!S.paused && connected() && mine(actor(st)) ? actor(st) : null);
const moverOf = (st) => (myActor(st) && st.phase === 'think' ? myActor(st) : null);
// what the piece controls need to know: who may move now, and whether my clock press is due
function turn() {
  const st = state();
  return { st, side: moverOf(st), pressDue: st.phase === 'press' && !!myActor(st) };
}
const pieceAt = (st, square) => st.board.find((p) => p.square === square);

function playerName(side) {
  if (S.mode === 'two') return NAMES[side];
  if (side === S.seat) return 'You';
  return S.mode === 'bot' ? 'Bot' : 'Opponent';
}

// ---- acting

function act(side, action, time = now()) {
  if (!S || S.paused) return false;
  // online, the events come back through onUpdate; locally they are returned, even by a refusal
  const result = S.online ? S.net.act(action) : S.game.act(side, action, time);
  if (!S.online) handle(result.events);
  if (result.ok) return true;
  if (result.error && action.type !== 'move' && action.type !== 'press') flash('That is not possible right now');
  return false;
}

function flash(message, ms = 2500) {
  S.flash = { message, until: now() + ms };
  S.dirty = true;
  say(message);
}

// The optional automatic clock press: a normal press, once, when the piece touches down.
function autoAllowed(st) {
  return prefs.autoPress && st.phase === 'press' && !!myActor(st) && !st.claimable;
}
function cancelAuto() {
  if (!S?.auto) return;
  clearTimeout(S.auto.timer);
  S.auto = null;
  S.dirty = true;
}
function scheduleAuto(touchDown) {
  if (!S?.atTable || S.auto || !autoAllowed(state())) return;
  const session = S;
  const pending = { side: myActor(state()) };
  S.auto = pending;
  S.dirty = true;
  const fire = () => {
    if (session !== S || S.auto !== pending) return;
    cancelAuto();
    const st = state();
    if (autoAllowed(st) && myActor(st) === pending.side) act(pending.side, { type: 'press' });
  };
  // the cap keeps a hidden tab or a slow frame from holding the clock
  pending.timer = setTimeout(fire, touchDown ? 700 : 350);
  touchDown?.then(fire);
}

function handle(events = []) {
  const session = S;
  if (!session || !events.length) return;
  // the live board first, as it was before anything that just happened on it
  if (session.look && events.some((e) => e.type === 'move' || e.type === 'over' || e.type === 'offer')) {
    const st = state();
    const moved = events.filter((e) => e.type === 'move').length;
    session.look = null;
    showPosition(moved ? positionAt(st.history, st.history.length - moved) : st);
  }
  for (const event of events) {
    if (session !== S) return;
    if (event.type === 'status') { onStatus(); continue; }
    if (event.type === 'look') { onLook(); continue; }
    if (!S.atTable) continue;
    if (event.type === 'antic') { showStrike(event.side, event.kind); continue; }
    const mover = event.side;
    if (event.type === 'move') {
      S.mated = !!event.mate;
      S.fast = state().clock[mover] < 20000;
    }
    // before the view plays it: a hand that is out has to be free to move, or to be clasped
    if (event.type === 'move') dropHand();
    else if (event.type === 'over') dropHand(event.result.reason === 'agreement' ? 'accept' : 'lapse');
    const done = Promise.resolve(view.play(event, { fast: event.type === 'move' && S.fast }));
    if (event.type === 'move' || event.type === 'press') {
      session.busy[mover] += 1;
      done.then(() => { session.busy[mover] -= 1; });
    }
    if (event.type === 'move') {
      S.shown = boardKey(state());
      cancelAuto();
      closePromotion();
      const { from, to, piece, captured, san } = event.move;
      say(`${playerName(mover)}: ${PIECES[letter(piece)] ?? ''} ${from} to ${to}${captured ? ', capture' : ''}. ${san}`);
      if (event.check && !event.mate) shout('Check');
      done.then(() => {
        if (session !== S) return;
        if (event.check && !event.mate) audio.check();
      });
      scheduleAuto(done);
    } else if (event.type === 'press') {
      cancelAuto();
      apply(controls.reset());
      if (S.mode === 'two' && prefs.turn) turnView(other(mover));
    } else if (event.type === 'offer') {
      say(`${playerName(mover)} offered a draw`);
      offerHand();
      if (S.mode === 'bot' && mover === S.seat) {
        const bot = other(S.seat);
        botReady.then((engine) => { if (session === S) engine.offered(S.game, bot, (action) => act(bot, action)); });
      }
    } else if (event.type === 'answer') {
      flash(event.yes ? 'Draw agreed' : 'Draw declined');
      // a yes ends the game, and the hand is clasped there; a no brushes it away, if it is still out
      if (!event.yes && S.hand) {
        S.refusal = mover;
        // with no contact to come (play-fighting off, a busy hand, a photo face) the huh goes at once
        if (!dropHand('decline')) audio.contact({ kind: 'huh', voice: personOf(mover).voice, position: { x: 0 } });
      }
    } else if (event.type === 'over') {
      finish(event.result);
    } else if (event.type === 'low') {
      audio.low(event.seconds);
      view.lowTime(event.side, true);
      shout(`${playerName(event.side)}: ${event.seconds} seconds left`);
    }
  }
  if (session !== S) return;
  save();
  driveBot();
  mark();
  refresh();
}

// ---- the end of a game

const REASONS = {
  checkmate: 'Checkmate', stalemate: 'Stalemate', insufficient: 'Neither side can checkmate',
  fivefold: 'The same position five times', threefold: 'The same position three times',
  seventyfive: 'Seventy-five moves without a capture or pawn move', fifty: 'Fifty moves without a capture or pawn move',
  agreement: 'Draw agreed', flag: 'Time ran out', resign: 'Resignation', abandoned: 'The other player left',
};
function reasonText({ winner, reason }) {
  const words = REASONS[reason] ?? reason;
  return !winner && ['flag', 'resign', 'abandoned'].includes(reason) ? `${words}, but no checkmate was possible` : words;
}

function resultTitle({ winner }) {
  if (!winner) return 'Draw';
  if (S.mode === 'two') return `${NAMES[winner]} wins`;
  return winner === S.seat ? 'You won' : 'You lost';
}

function finish(result) {
  cancelAuto();
  if (closePromotion()) view.drop();
  closeMenu();
  S.showCursor = false; // Left and Right look back through the finished game
  apply(controls.reset());
  S.over = result;
  audio.gameOver(true);
  if (S.mode === 'bot') botReady.then((engine) => engine.cancel());
  if (result.reason === 'flag') audio.flag();
  if (!S.mated) audio.end();
  const title = resultTitle(result);
  const reason = reasonText(result);
  shout(`${title}. ${reason}.`);
  // let the king fall before the card covers part of the table
  const session = S;
  S.resultTimer = setTimeout(() => {
    if (session !== S) return;
    text($('result-title'), title);
    text($('result-reason'), reason);
    $('rematch').disabled = false;
    text($('rematch'), 'Rematch');
    $('result').show();
    $('rematch').focus({ preventScroll: true });
    S.dirty = true;
  }, reducedMotion ? 300 : 1800);
}

// ---- looking back: only a look, the game, the clocks and the save go on

const showPosition = (at) => view.show(at.board, at.captured, !!S.look);
function lookLabel(st) {
  const count = st.history.length;
  const where = S.look.ply
    ? `Move ${S.look.ply} of ${count}, ${S.look.lastMove.san}`
    : `Start of the game, ${count} move${count > 1 ? 's' : ''} back`;
  // the press button is hidden while looking back, so a running clock of yours is said in words
  const { running } = st.clock;
  if (!mine(running)) return where;
  return `${where}. ${S.mode === 'two' ? `${NAMES[running]}'s` : 'Your'} clock is running`;
}

// The table as it stood after `ply` half-moves; the last one is the live game again.
function lookAt(ply) {
  const st = state();
  const count = st.history.length;
  const to = Math.max(0, Math.min(count, ply));
  if (to === (S.look?.ply ?? count)) return;
  if (!S.look) {
    cancelPromotion();
    apply(controls.reset());
    setHover(null);
    S.showCursor = false;
  }
  S.look = to === count ? null : { ply: to, ...positionAt(st.history, to) };
  if (S.look) { dropHand(); disarm(); }
  showPosition(S.look ?? st);
  if (!S.look) offerHand();
  audio.contact({ kind: 'place', piece: 'p', soft: true });
  say(S.look ? lookLabel(st) : `Back to the game, ${st.history.at(-1)} played last`);
  mark();
  refresh();
}
const lookStep = (by) => lookAt((S.look?.ply ?? state().history.length) + by);
function backToGame() {
  if (S?.look) lookAt(Infinity);
}

$('prev').onclick = () => { audio.unlock(); lookStep(-1); };
$('next').onclick = () => { audio.unlock(); lookStep(1); };
// a held Enter is one press: a button that goes dead hands focus on, and the repeats would step straight back
for (const id of ['browse', 'ends']) $(id).addEventListener('keydown', (event) => { if (event.repeat && event.key === 'Enter') event.preventDefault(); });
$('live').onclick = () => { backToGame(); focusTable(); };

// ---- selection, marks and moving

function mark() {
  if (!S?.atTable) return;
  S.dirty = true;
  if (S.look) {
    const { lastMove, check } = S.look;
    view.marks({ selected: null, targets: [], cursor: null, check, last: lastMove && { from: lastMove.from, to: lastMove.to, arrow: true } });
    return;
  }
  const st = state();
  view.marks({
    ...controls.marks(st),
    last: st.lastMove ? {
      from: st.lastMove.from, to: st.lastMove.to,
      // an arrow for the other player's move, once the clock is pressed; with two at this device the
      // last move is always the other one's, whichever way the table is turned
      arrow: (S.mode === 'two' || st.board.find((p) => p.square === st.lastMove.to)?.color !== S.viewSide) && st.phase !== 'press',
    } : null,
    check: st.check,
    cursor: S.showCursor ? S.cursor : null,
  });
}

// Carries out what the piece controls decided. `point` is where the pointer is (none for keys).
function apply(effects, point, time) {
  for (const effect of effects) {
    if (effect.type === 'select') {
      view.select(effect.square); // the hand moves in this same frame
    } else if (effect.type === 'move') commit(effect, point, time);
    else if (effect.type === 'drop') view.drop();
    else if (effect.type === 'look') view.look(effect.dx, effect.dy);
    else if (effect.type === 'releaseLook') view.releaseLook();
    else if (effect.type === 'press') pressClock(time);
    else mark();
  }
}

function commit({ from, to, promotion }, point, time) {
  const side = moverOf(state());
  if (!side) putBack();
  else if (promotion) openPromotion(from, to, point);
  else if (!act(side, { type: 'move', from, to }, time)) putBack();
}

function putBack() {
  view.drop();
  view.select(null);
  apply(controls.reset());
}

// Nothing is committed until a piece is chosen: the pawn waits in the hand, the clock runs.
function openPromotion(from, to, point) {
  const square = view.screenOf(to);
  view.drag(from, square.x, square.y);
  S.promotion = { from, to };
  S.showCursor = false;
  const picker = $('promotion');
  picker.classList.remove('upward');
  picker.hidden = false;
  pickerPressed = false;
  const first = picker.firstElementChild;
  const { offsetWidth: width, offsetHeight: height } = picker;
  const half = first.offsetHeight / 2 + 4;
  const at = point ?? square;
  const upward = at.y - half + height > innerHeight - 8;
  picker.classList.toggle('upward', upward);
  picker.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, at.x - width / 2))}px`;
  picker.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, upward ? at.y + half - height : at.y - half))}px`;
  first.focus({ preventScroll: true });
  say('Choose the new piece: Queen, Rook, Bishop or Knight');
}

function closePromotion() {
  const open = !$('promotion').hidden;
  $('promotion').hidden = true;
  if (S) S.promotion = null;
  return open;
}

function cancelPromotion() {
  if (!closePromotion()) return;
  putBack();
  focusTable();
}

function choosePromotion(piece) {
  const pending = S?.promotion;
  if (!pending) return;
  closePromotion();
  const side = moverOf(state());
  if (!side || !act(side, { type: 'move', from: pending.from, to: pending.to, promotion: piece })) putBack();
  focusTable();
}

// A tap that opened the picker also ends in a click, on whatever now lies under the finger:
// only a click whose press began on the picker (or a key, detail 0) chooses.
let pickerPressed = false;
$('promotion').addEventListener('pointerdown', () => { pickerPressed = true; });
for (const el of $('promotion').children) {
  el.onclick = (event) => {
    if (event.detail && !pickerPressed) return;
    audio.unlock();
    choosePromotion(el.dataset.piece);
  };
}

// a press anywhere else puts the pawn back, and does nothing more
document.addEventListener('pointerdown', (event) => {
  if ($('promotion').hidden || $('promotion').contains(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  cancelPromotion();
}, true);

function pressClock(time) {
  if (S.look) return;
  const st = state();
  const side = myActor(st);
  if (side && st.phase === 'press') act(side, { type: 'press' }, time);
}

// ---- pointer

const pointers = new Map();
let pinch = 0;
const hover = { x: 0, y: 0, pending: false, square: null };
const last = { x: 0, y: 0 }; // the newest pointer position, for the dragged piece

const spread = () => {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
};

function setHover(square) {
  if (hover.square === square) return;
  hover.square = square;
  view.hover(square);
}

// Once a frame, with the latest pointer position only.
function pointerFrame() {
  if (controls.dragging) view.drag(controls.dragging, last.x, last.y);
  if (!hover.pending || S.look) return;
  hover.pending = false;
  const st = S.snap;
  const side = st && moverOf(st);
  if (controls.selected) return;
  const hit = side && view.pick(hover.x, hover.y, { touch: false, targets: [] });
  setHover(hit && hit.piece?.color === side ? hit.square : null);
}

// a pointer event as the piece controls see it
function inputOf(event, targets) {
  const { clientX: x, clientY: y, button, buttons, pointerType } = event;
  last.x = x;
  last.y = y;
  const hit = S?.atTable ? view.pick(x, y, { touch: pointerType === 'touch', targets }) : null;
  return { x, y, button, buttons, hit };
}
const table = () => (S?.atTable ? turn() : { st: null, side: null });
const chosenTargets = (st) => (st && controls.selected ? [...destinations(st, controls.selected).keys()] : []);

canvas.addEventListener('pointerdown', (event) => {
  audio.unlock();
  if (!view || event.button === 1) return;
  if (!$('menu').hidden) { closeMenu(); return; }
  // touching the board ends a look back, and does nothing more
  if (S?.look && view.pick(event.clientX, event.clientY, { touch: event.pointerType === 'touch', targets: [] })) return backToGame();
  canvas.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pointers.size === 2) {
    apply(controls.cancel());
    pinch = spread();
    return;
  }
  if (S) S.showCursor = false;
  hover.pending = false;
  hover.square = null;
  const ctx = table();
  const input = inputOf(event, chosenTargets(ctx.st));
  if (event.button === 0) tellWaiting(input.hit?.square);
  apply(controls.down(input, ctx), input, event.timeStamp);
  if (S?.promotion) event.preventDefault(); // or the browser moves focus off the picker
});

canvas.addEventListener('pointermove', (event) => {
  const down = pointers.get(event.pointerId);
  if (!down) {
    if (event.pointerType !== 'touch' && S?.atTable) {
      hover.x = event.clientX;
      hover.y = event.clientY;
      hover.pending = true;
    }
    return;
  }
  down.x = event.clientX;
  down.y = event.clientY;
  if (pointers.size === 2) {
    const next = spread();
    view.zoom((pinch - next) * 3);
    pinch = next;
    return;
  }
  const ctx = table();
  const input = inputOf(event, chosenTargets(ctx.st));
  apply(controls.move(input, ctx), input, event.timeStamp);
});

canvas.addEventListener('pointerup', (event) => {
  if (!pointers.delete(event.pointerId)) return;
  const ctx = table();
  const input = inputOf(event, chosenTargets(ctx.st));
  apply(controls.up(input, ctx), input, event.timeStamp);
});

canvas.addEventListener('pointercancel', (event) => {
  pointers.delete(event.pointerId);
  apply(controls.cancel());
});
canvas.addEventListener('pointerleave', () => {
  hover.pending = false;
  if (view && !pointers.size) setHover(null);
});
canvas.addEventListener('contextmenu', (event) => event.preventDefault()); // right click draws on the board

canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  view?.zoom(event.deltaY);
}, { passive: false });

canvas.addEventListener('webglcontextlost', (event) => {
  event.preventDefault();
  if (!S || S.over) return;
  if (S.online) notice('The display was interrupted.', [['Resume', () => notice(null), true]]);
  else pause('The display was interrupted. ');
});

// ---- keyboard

// keys that move around mean a keyboard player; Space alone is just hitting the clock
const keyboardPlayer = (on) => document.documentElement.classList.toggle('keys', on);
document.addEventListener('keydown', (event) => { if (event.key !== ' ') keyboardPlayer(true); }, true);
document.addEventListener('pointerdown', () => keyboardPlayer(false), true);

function moveCursor(dx, dy) {
  const flip = S.viewSide === 'b' ? -1 : 1;
  // the side view looks across the board, so screen-right runs down the ranks
  const [df, dr] = prefs.spectator ? [dy * -flip, dx * -flip] : [dx * flip, -dy * flip];
  const clamp = (v) => Math.max(0, Math.min(7, v));
  if (!S.showCursor) S.showCursor = true;
  else S.cursor = 'abcdefgh'[clamp(S.cursor.charCodeAt(0) - 97 + df)] + (clamp(Number(S.cursor[1]) - 1 + dr) + 1);
  const st = state();
  const piece = pieceAt(st, S.cursor);
  say(`${S.cursor}, ${piece ? `${NAMES[piece.color]} ${PIECES[piece.type]}` : 'empty'}${chosenTargets(st).includes(S.cursor) ? ', can move here' : ''}`);
  mark();
}

// Enter is a click on the cursor square
function chooseAtCursor(time) {
  if (!S.showCursor) return moveCursor(0, 0);
  const ctx = turn();
  if (!ctx.side) return tellWaiting(S.cursor);
  const input = { x: 0, y: 0, button: 0, buttons: 1, hit: { kind: 'square', square: S.cursor } };
  apply(controls.down(input, ctx), null, time);
  apply(controls.up(input, ctx), null, time);
  const piece = controls.selected && pieceAt(ctx.st, controls.selected);
  if (piece) say(`${PIECES[piece.type]} ${controls.selected} picked up, ${new Set(destinations(ctx.st, controls.selected).values()).size} moves`);
}

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const STEPS = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
// where those keys look back: the board, and the buttons that have no use for them
const browsable = (el) => el === canvas || el === document.body || !!el.closest?.('#result, #browse');

document.addEventListener('keydown', (event) => {
  // K pauses; K or Escape resumes
  const key = event.key.toLowerCase();
  if (S?.atTable && !event.ctrlKey && !event.metaKey && !event.altKey && $('menu').hidden
    && (key === 'k' || (key === 'escape' && S.paused)) && !S.online && !S.over) {
    if (!event.repeat) {
      audio.unlock();
      if (S.paused) resume();
      else pause();
    }
    event.preventDefault();
    return;
  }
  if (S?.promotion && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const key = event.key.toLowerCase();
    if (key === 'escape') cancelPromotion();
    else if (key.length === 1 && 'qrbn'.includes(key)) choosePromotion(key);
    else return;
    event.preventDefault();
    return;
  }
  if (event.key === 'Escape' && !$('menu').hidden) {
    closeMenu();
    $('menu-button').focus();
    return;
  }
  if (!S?.atTable || event.ctrlKey || event.metaKey || event.altKey) return;
  // Left and Right move the square cursor only while it shows
  if (event.key in STEPS && !(S.showCursor && ARROWS[event.key]) && browsable(event.target)) {
    if (!pointers.size) lookStep(STEPS[event.key]); // not while a piece is held
    event.preventDefault();
    return;
  }
  // buttons, fields and dialogs keep their own keys
  if (event.target !== canvas && event.target !== document.body) return;
  if (ARROWS[event.key]) { backToGame(); moveCursor(...ARROWS[event.key]); }
  else if (event.key === 'Enter') { audio.unlock(); backToGame(); if (!event.repeat) chooseAtCursor(event.timeStamp); }
  else if (event.key === 'Escape') {
    if (S.look) backToGame();
    else { S.showCursor = false; apply(controls.reset(true)); }
  }
  else if (event.key === ' ') { audio.unlock(); if (!event.repeat) pressClock(event.timeStamp); }
  else if (event.key.toLowerCase() === 's') { audio.unlock(); if (!event.repeat) myStrike(); }
  else if (event.key.toLowerCase() === 'p') { audio.unlock(); if (!event.repeat) myStrike('punch'); }
  else return;
  event.preventDefault();
});

// ---- HUD

function formatClock(ms) {
  const left = Math.max(0, ms);
  const tenths = left < 20000;
  const total = tenths ? Math.ceil(left / 100) / 10 : Math.ceil(left / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total - minutes * 60;
  return `${minutes}:${tenths ? seconds.toFixed(1).padStart(4, '0') : String(seconds).padStart(2, '0')}`;
}

const face = { w: 0, b: 0, running: null, phase: 'setup' }; // reused: no allocation per frame

// Every frame: only the running clock moves, and the DOM is touched only when its digits change.
function clocks(time) {
  const st = S.snap;
  const { running } = st.clock;
  const elapsed = time - S.at;
  face.w = Math.max(0, st.clock.w - (running === 'w' ? elapsed : 0));
  face.b = Math.max(0, st.clock.b - (running === 'b' ? elapsed : 0));
  face.running = running;
  face.phase = st.phase;
  view.clock(face);
  const top = other(S.viewSide);
  for (const [chip, side] of [[$('chip-top'), top], [$('chip-bottom'), S.viewSide]]) {
    text(chip.lastElementChild, formatClock(face[side]));
    chip.classList.toggle('running', running === side);
    chip.classList.toggle('low', face[side] < 30000);
  }
  // soft ticking below 30 s, louder in the last 10, for the people at this device
  const left = running ? face[running] : Infinity;
  const second = left < 30000 && left > 0 && !S.over && mine(running) ? Math.ceil(left / 1000) : 0;
  if (second && second !== S.second) audio.tick(left < 10000);
  S.second = second;
}

const waitingText = (st) => `Opponent played ${st.history.at(-1)}. Waiting for them to press the clock`;
// online, a piece reached for while the other side still has to press: say why nothing happens
function tellWaiting(square) {
  if (!S?.online || !S.atTable) return;
  const st = state();
  if (st.phase === 'press' && !mine(actor(st)) && pieceAt(st, square)?.color === S.seat) flash(waitingText(st));
}

function statusLine(st) {
  if (S.flash && S.flash.until > now()) return S.flash.message;
  if (S.look) return 'Looking back. Tap the board to return';
  if (st.phase === 'over') return ''; // the result card says it
  if (st.phase === 'ruling') return 'Waiting for the ruling';
  if (!connected()) {
    const grace = S.net.status().graceMs;
    return grace ? `Reconnecting, ${Math.ceil(grace / 1000)} s` : 'Reconnecting';
  }
  if (S.paused) return 'Clocks stopped';
  const side = myActor(st);
  const who = S.mode === 'two' && side ? `${NAMES[side]}: ` : '';
  const check = st.check && st.phase === 'think' ? 'Check. ' : '';
  const san = st.history.at(-1);
  const opponent = S.mode === 'bot' ? 'Bot' : 'Opponent';
  if (side && st.phase === 'press') {
    if (S.auto) return 'Hitting the clock';
    if (st.claimable) return `${who}Claim the draw or press your clock`;
    return `${who}Press your clock${now() - S.unpressedAt > 3000 ? ': Space, or click the clock. Automatic press is in the menu' : ''}`;
  }
  if (side && controls.selected) return `${check}${who}Tap a square`;
  // what the other player just did stays in words until you pick something up
  if (side && san) {
    return S.mode === 'two' ? `${check}${NAMES[other(side)]} played ${san}. ${NAMES[side]} to move` : `${check}${opponent} played ${san}. Your move`;
  }
  if (side) return `${who}Tap a piece`;
  // after a moment, so that an automatic press never flashes it
  if (st.phase === 'press' && san && S.mode !== 'two') return S.online && now() - S.unpressedAt > 1500 ? waitingText(st) : `${opponent} played ${san}`;
  if (st.phase === 'think' || st.phase === 'press') return `${check}${S.mode === 'bot' ? 'The bot is thinking' : 'Your opponent’s turn'}`;
  return '';
}

let history = -1;

function updateHud(st) {
  for (const [chip, side] of [[$('chip-top'), other(S.viewSide)], [$('chip-bottom'), S.viewSide]]) {
    text(chip.firstElementChild, S.mode === 'two' ? NAMES[side] : `${playerName(side)}, ${NAMES[side]}`);
  }
  text($('status'), statusLine(st));
  // an old "Check" must not linger in the live region once the king is safe
  if (!st.check && $('shout').textContent.startsWith('Check') && !S.over) text($('shout'), '');
  const side = myActor(st);
  set($('press'), 'hidden', !(side && st.phase === 'press' && !S.auto && !S.look));
  $('press').classList.toggle('nudge', now() - S.unpressedAt > 3000);
  set($('claim'), 'hidden', !(side && st.claimable));
  const live = !S.over && st.phase !== 'over';
  if (S.hand && st.offer !== S.hand) dropHand(); // the offer went with no event to say so
  updateEnds(st, live, side);

  const slap = S.antics.may(S.viewSide, anticCtx(S.viewSide));
  set($('slap'), 'hidden', !live || ['off', 'photo'].includes(slap.reason));
  set($('slap'), 'disabled', !slap.ok);
  set($('punch'), 'hidden', $('slap').hidden);
  set($('punch'), 'disabled', !slap.ok);
  // online the other player's no is said under the buttons, not left to be guessed
  const refused = slap.reason === 'peer-off' && !$('slap').hidden && connected();
  set($('antic-why'), 'hidden', !refused);
  if (refused) text($('antic-why'), S.net.status().peerLook?.who ? 'Your opponent has play-fighting off' : 'Your opponent\u2019s page cannot play-fight');

  const waiting = st.phase === 'think' && st.clock.running && !mine(st.clock.running) ? st.clock.running : null;
  if (waiting !== S.thinking) {
    if (S.thinking) view.thinking(S.thinking, false);
    if (waiting) view.thinking(waiting, true);
    S.thinking = waiting;
  }

  const count = st.history.length;
  set($('browse'), 'hidden', !count);
  // a focused button that goes dead or away passes the focus to its neighbour
  const at = document.activeElement;
  const stranded = (at === $('prev') && S.look?.ply === 0) ? $('next') : ((at === $('next') || at === $('live')) && !S.look) ? $('prev') : null;
  set($('prev'), 'disabled', S.look?.ply === 0);
  set($('next'), 'disabled', !S.look);
  set($('ply'), 'hidden', !S.look);
  set($('live'), 'hidden', !S.look);
  if (S.look) text($('ply'), lookLabel(st));
  stranded?.focus();
  for (const id of ['pause', 'menu-pause']) set($(id), 'hidden', S.online || !live || !!S.paused);

  if (history !== st.history.length) {
    history = st.history.length;
    const rows = [];
    for (let i = 0; i < st.history.length; i += 2) {
      const row = document.createElement('li');
      const number = document.createElement('b');
      number.textContent = `${i / 2 + 1}.`;
      const cells = [0, 1].map((k) => Object.assign(document.createElement('span'), { textContent: st.history[i + k] ?? '' }));
      row.append(number, ...cells);
      rows.push(row);
    }
    $('moves').replaceChildren(...rows);
    $('moves').scrollTop = 1e6;
  }

  if (S.online && S.over && $('result').open && !S.rematching) {
    text($('rematch'), S.net.status().message === 'Opponent wants a rematch' ? 'Accept rematch' : 'Rematch');
  }

  // a draw offer is answered by the other person at this device, or by me online
  const by = !S.over && !S.paused && st.offer;
  const answerer = by && S.mode !== 'bot' && mine(other(by)) ? other(by) : null;
  if (S.online && S.stage === 'reconnecting') notice('Opponent disconnected, reconnecting');
  else if (S.online && S.stage === 'absent') {
    // a guest out of allowance and cut off on its own move: its clock stands still here only,
    // the host's copy, which decides, may well be running it
    const lost = S.mode === 'guest' && st.side === S.seat && 'Connection lost. Your clock may still be running.';
    // waiting on is not giving up the claim: it stays one tap away
    if (S.keepWaiting) notice(lost || 'Waiting for your opponent.', [['Claim win', () => S.net.claimWin()]]);
    else {
      notice(lost || 'Your opponent has not returned.', [
        ['Claim win', () => S.net.claimWin(), true],
        ['Keep waiting', () => { S.keepWaiting = true; S.dirty = true; }],
      ]);
    }
  } else if (answerer) {
    notice(`${S.mode === 'two' ? NAMES[by] : 'Your opponent'} offers a draw.`, [
      ['Accept', () => act(answerer, { type: 'answer', yes: true }), true],
      ['Decline', () => act(answerer, { type: 'answer', yes: false })],
    ]);
  } else if (!noticeKey.startsWith('The display')) notice(null);
}

// Draw and Resign, on the table
function updateEnds(st, live, side) {
  set($('ends'), 'hidden', !live);
  if (!live) return;
  const who = menuSide() ?? S.viewSide;
  const offered = st.offer === who || !!(S.online ? S.net.snapshot().state : S.game.snapshot(now())).offered?.[who];
  const why = S.look ? 'You are looking back at an earlier position'
    : S.paused ? 'The game is paused'
      : !connected() ? 'Not connected'
        : st.offer && st.offer !== who ? 'Answer the offer first'
          : offered ? 'Draw offered. You may offer again after the next clock press'
            : !side ? 'You can offer on your own turn' : '';
  text($('offer'), offered ? 'Draw offered' : 'Draw');
  set($('offer'), 'disabled', !!why);
  set($('offer'), 'title', why);
  set($('resign'), 'disabled', !!S.look || !!S.paused || !connected());
  // armed for one side, it must not go off for the other
  if (armed && menuSide() !== armedSide) disarm();
}

function turnView(side) {
  S.viewSide = side;
  S.cursor = side === 'w' ? 'e2' : 'e7';
  view.setSeat(side);
  S.dirty = true;
}

function closeMenu() {
  $('menu').hidden = true;
  $('menu-button').setAttribute('aria-expanded', 'false');
  disarm();
}

$('menu-button').onclick = () => {
  audio.unlock();
  if (!$('menu').hidden) { closeMenu(); focusTable(); return; }
  $('menu').hidden = false;
  $('menu-button').setAttribute('aria-expanded', 'true');
};

let armed = 0;
let armedSide = null;
let armedAt = 0;
function disarm() {
  clearTimeout(armed);
  armed = 0;
  $('resign').classList.remove('armed');
  text($('resign'), 'Resign');
}
// in two-player mode the player whose turn it is offers and resigns
const menuSide = () => (S.mode === 'two' ? actor(state()) : S.seat);

$('resign').onclick = () => {
  const side = menuSide();
  if (!side) return;
  if (!armed) {
    armedSide = side;
    armedAt = performance.now();
    $('resign').classList.add('armed');
    text($('resign'), S.mode === 'two' ? `Tap again: ${NAMES[side]} resigns` : 'Tap again to resign');
    armed = setTimeout(disarm, 3000);
    return;
  }
  // the second half of a double click is not a second thought
  if (side !== armedSide || performance.now() - armedAt < 500) return;
  closeMenu();
  act(side, { type: 'resign' });
  focusTable();
};
$('offer').onclick = () => {
  const side = menuSide();
  closeMenu();
  if (side && act(side, { type: 'offer' }) && S.mode !== 'two') flash('Draw offered');
  focusTable();
};
$('claim').onclick = () => {
  const side = myActor(state());
  if (side) act(side, { type: 'claim' });
  focusTable();
};
$('press').onclick = (event) => {
  audio.unlock();
  pressClock(event.timeStamp);
  focusTable();
};

function syncPrefControls() {
  $('opt-sound').checked = prefs.sound;
  $('opt-spectator').checked = prefs.spectator;
  for (const box of document.querySelectorAll('[data-pref]')) box.checked = !!prefs[box.dataset.pref];
  audio.muted = !prefs.sound;
  audio.background = prefs.background;
}

$('opt-sound').onchange = (event) => { prefs.sound = event.target.checked; audio.muted = !prefs.sound; audio.unlock(); savePrefs(); };
$('opt-spectator').onchange = (event) => {
  prefs.spectator = event.target.checked;
  savePrefs();
  view.setMode(prefs.spectator ? 'spectator' : 'fpp');
};
for (const box of document.querySelectorAll('[data-pref]')) {
  box.onchange = () => {
    const name = box.dataset.pref;
    prefs[name] = box.checked;
    savePrefs();
    syncPrefControls();
    if (name === 'autoPress') {
      if (prefs.autoPress) scheduleAuto();
      else cancelAuto();
    }
    if (name === 'background') audio.unlock();
    if (name === 'antics') S?.net?.setLook({ antics: prefs.antics });
    if (name === 'turn') {
      syncRadios();
      if (prefs.turn && S?.atTable) turnView(actor(state()) ?? S.viewSide);
    }
    if (S) S.dirty = true;
  };
}
$('slap').onclick = () => {
  audio.unlock();
  myStrike();
  focusTable();
};
$('punch').onclick = () => {
  audio.unlock();
  myStrike('punch');
  focusTable();
};

// ---- frame loop and clocks

function tickGame() {
  if (!S?.atTable || S.online || S.paused || S.over) return;
  handle(S.game.tick(now()));
}
setInterval(tickGame, 500); // a hidden tab has no frames

function frame(time) {
  requestAnimationFrame(frame);
  if (S?.atTable) {
    tickGame();
    const t = now();
    if (t - S.at > 250) {
      refresh();
      botAntics();
    }
    pointerFrame();
    clocks(t);
  }
  view.frame(time);
  // DOM writes come last, after anything that may have read the layout
  if (S?.atTable && S.dirty) {
    S.dirty = false;
    updateHud(S.snap);
  }
}

addEventListener('resize', () => view?.resize());

// ---- the bot

let botReady = null;
let botFallback = false; // the engine could not start, or gave up mid-game
function sayFallback() {
  if (botFallback && S?.mode === 'bot') flash('Engine unavailable: playing a weaker built-in bot', 6000);
}
function loadBot() {
  botReady ??= import('./bot.js').then(({ createBot }) => {
    const engine = createBot({
      createWorker: () => new Worker(new URL('./vendor/stockfish/stockfish-19-lite-single.js', import.meta.url)),
      random: Math.random,
      setTimeout: (...args) => window.setTimeout(...args),
      clearTimeout: (id) => window.clearTimeout(id),
      now,
      onFallback: (on) => { botFallback = on; sayFallback(); },
    });
    engine.ready.then(({ fallback }) => {
      botFallback ||= fallback;
      engineReady = true;
      readiness();
      sayFallback();
    });
    return engine;
  });
  return botReady;
}

function driveBot() {
  if (!S || S.mode !== 'bot' || S.paused || S.over) return;
  const bot = other(S.seat);
  if (actor(state()) !== bot) return;
  const session = S; // turn() ignores a repeat call for the same position
  loadBot().then((engine) => {
    if (session === S && !S.paused && !S.over) engine.turn(S.game, bot, (action) => session === S && act(bot, action));
  });
}

// ---- sessions

function dispose() {
  intent += 1;
  if (!S) return;
  cancelAuto();
  dropHand();
  clearTimeout(S.resultTimer);
  clearTimeout(S.botStrike);
  audio.gameOver(false);
  botReady?.then((engine) => engine.cancel());
  S.net?.dispose();
  if (closePromotion()) view.drop();
  apply(controls.reset(true));
  setHover(null);
  view.thinking('w', false);
  view.thinking('b', false);
  view.lowTime('w', false);
  view.lowTime('b', false);
  view.marks({ selected: null, targets: [], last: null, check: null, cursor: null });
  S = null;
  history = -1;
  document.body.classList.remove('paused');
  document.title = TITLE;
  closeMenu();
  notice(null);
  if ($('result').open) $('result').close();
  $('hud').hidden = true;
}

function open(session) {
  dispose();
  const seat = session.seat ?? 'w';
  S = {
    viewSide: seat, cursor: seat === 'w' ? 'e2' : 'e7', auto: null, look: null,
    place: placeShown ?? DEFAULT_PLACE, people: peopleShown ?? DEFAULT_PEOPLE,
    busy: { w: 0, b: 0 }, antics: createAntics({ now, random: Math.random }),
    ...session,
  };
  $('row-turn').hidden = S.mode !== 'two';
}

function showTable() {
  hideCard();
  $('setup').hidden = true;
  $('hud').hidden = false;
  document.title = TITLE;
  S.atTable = true;
  S.look = null;
  audio.gameOver(false);
  const st = state();
  S.shown = boardKey(st);
  view.reset({ board: st.board, captured: st.captured, human: S.mode === 'two' ? null : S.seat });
  view.setSeat(S.viewSide);
  view.setMode(prefs.spectator ? 'spectator' : 'fpp');
  focusTable();
  sayFallback();
  offerHand(); // a saved game may have been left with one open
  mark();
  refresh();
}

function startLocal({ mode, seat, minutes, inc }) {
  open({ mode, seat, minutes, inc, game: createGame({ minutes, inc, now: now() }) });
  if (mode === 'bot') loadBot();
  showTable();
  S.game.start(now());
  save();
  driveBot();
  mark();
  refresh();
}

// Bot and two-player games only: online, one player may not stop the other's clock alone.
function pause(why = '') {
  if (!S?.atTable || S.online || S.paused || S.over) return;
  closeMenu();
  backToGame();
  cancelAuto();
  cancelPromotion();
  apply(controls.reset());
  botReady?.then((engine) => engine.cancel());
  handle(S.game.pause(now()));
  if (S.over) return; // the flag had already fallen
  S.paused = true;
  dropHand();
  const st = state();
  view.sync(st.board, st.captured); // settles the hands, which calls off a slap in flight
  save();
  mark();
  refresh();
  audio.gameOver(true); // the room steps back, as it does when a game ends
  document.body.classList.add('paused');
  card('paused', {
    title: 'Game paused',
    body: `${why}Both clocks are stopped.`,
    actions: [['Resume', resume, true], ['New game', () => { if (confirm('Leave this game? It will be lost.')) leave(); }]],
  });
  say('Game paused');
}

function resume() {
  if (!S?.paused) return;
  backToGame();
  S.paused = false;
  hideCard();
  document.body.classList.remove('paused');
  audio.gameOver(false);
  S.game.resume(now());
  offerHand();
  driveBot();
  // the bot's answer to a draw offer was called off with its thinking
  const session = S;
  if (S.mode === 'bot' && state().offer === S.seat) {
    loadBot().then((engine) => { if (session === S && !S.paused) engine.offered(S.game, other(S.seat), (action) => act(other(S.seat), action)); });
  }
  scheduleAuto();
  mark();
  refresh();
  focusTable();
  say('Game resumed');
}
$('pause').onclick = $('menu-pause').onclick = () => { audio.unlock(); pause(); };

// writing storage waits for an idle moment, so it never lands inside a frame
let saveQueued = false;
function save() {
  if (saveQueued) return;
  saveQueued = true;
  if (window.requestIdleCallback) requestIdleCallback(writeSave, { timeout: 1000 });
  else setTimeout(writeSave, 100);
}
// Joining over a waiting game: its save stays until the new game has started (the player is at the
// table), so a failed, refused or abandoned join still has it to offer. Returns that save.
function otherSave() {
  const kept = S?.online && !S.atTable ? read('sessionStorage', SAVE) : null;
  return kept && kept.gameId !== S.gameId ? kept : null;
}
function writeSave() {
  saveQueued = false;
  if (!S) return;
  const waiting = otherSave(); // then this lobby is written beside it, not over it
  if (!waiting) write('sessionStorage', LOBBY, null);
  if (!S.online && S.over) return write('sessionStorage', SAVE, null);
  const { mode, seat, minutes, inc, gameId, token, place, people } = S;
  const snapshot = (S.online ? S.net : S.game).snapshot(now());
  // the place and the people sit beside the snapshot: the protocol accepts only its exact keys
  write('sessionStorage', waiting ? LOBBY : SAVE, { v: 1, mode, seat, minutes, inc, gameId, token, place, people, snapshot });
}
addEventListener('pagehide', writeSave);
// a hidden tab may be dropped without warning: save now, so the snapshot's time is fresh
document.addEventListener('visibilitychange', () => {
  audio.away = document.visibilityState === 'hidden';
  if (document.visibilityState === 'hidden') writeSave();
});
const forget = () => write('sessionStorage', SAVE, null);

// A local game is offered on a card; an online one reconnects at once, the other side is waiting.
function offerSaved(saved) {
  if (saved?.v !== 1) return;
  if (saved.mode === 'bot' || saved.mode === 'two') return offerResume(saved);
  card('rejoin', { title: 'Back to your game', body: 'Reconnecting.', actions: [['Cancel', leave]] });
  connect(saved.mode, { gameId: saved.gameId, token: saved.token, restore: saved.snapshot, people: saved.people });
}

function offerResume(saved) {
  // the saved position is already on the board behind the card, so nothing looks lost
  const mine = intent;
  viewReady.then((ready) => {
    if (!ready || mine !== intent) return;
    showPlace(placeId(saved.place));
    showPeople(pairOf(saved.people));
    try {
      const at = createGame({ minutes: saved.minutes, inc: saved.inc, now: now(), restore: saved.snapshot }).state(now());
      view.reset({ board: at.board, captured: at.captured, human: saved.mode === 'two' ? null : saved.seat });
    } catch (error) {
      console.error(error); // Resume reports an unreadable save
    }
  });
  card('resume', {
    title: 'Your game is waiting',
    body: `${saved.minutes} minutes${saved.inc ? `, +${saved.inc} seconds a move` : ''}. The clocks are stopped.`,
    actions: [
      ['Resume', async (el) => {
        el.disabled = true;
        const mine = ++intent;
        if (!(await viewReady) || mine !== intent) return;
        await Promise.all([showPlace(placeId(saved.place)), showPeople(pairOf(saved.people))]);
        if (mine !== intent) return;
        try {
          const game = createGame({ minutes: saved.minutes, inc: saved.inc, now: now(), restore: saved.snapshot });
          const { phase, side } = game.state(now());
          if (phase === 'setup') throw new Error('saved game is unreadable');
          open({ mode: saved.mode, seat: saved.seat, minutes: saved.minutes, inc: saved.inc, paused: true, game });
          if (S.mode === 'two' && prefs.turn) S.viewSide = side;
          showTable();
          resume();
        } catch (error) {
          console.error(error);
          forget();
          showSetup();
        }
      }, true],
      ['New game', () => { forget(); showSetup(); }],
    ],
  });
}

function showSetup() {
  dispose();
  write('sessionStorage', LOBBY, null); // whatever lobby there was has been left
  hideCard();
  if (idFrom(location.hash)) window.history.replaceState(null, '', location.pathname + location.search);
  $('setup').hidden = false;
  if (view) showStart();
  showPlace(setupPlace());
  showPeople(setupPeople());
  syncRadios();
  if (prefs.opponent === 'bot') loadBot();
  readiness();
  $('start').focus({ preventScroll: true });
}

// ---- challenge link

const loadPeer = () => new Promise((resolve, reject) => {
  if (window.Peer) return resolve(window.Peer);
  const script = document.createElement('script');
  script.src = new URL('./vendor/peerjs.min.js', import.meta.url);
  script.onload = () => resolve(window.Peer);
  script.onerror = () => { script.remove(); reject(new Error('PeerJS did not load')); };
  document.head.append(script);
});

async function connect(role, { gameId, terms, token, restore, people }) {
  const mine = ++intent;
  if (!(await viewReady) || mine !== intent) return;
  await showPlace(DEFAULT_PLACE);
  const [protocol, net] = await Promise.all([import('./protocol.js'), import('./net.js')]);
  if (mine !== intent) return;
  const id = gameId ?? net.newGameId();
  const secret = role === 'guest' ? token ?? net.newGameId() : undefined;
  // my face goes with me; across the table the one last heard of, or the usual one until it is
  let near = people ? pairOf(people).near : role === 'guest' ? joinFace() : pairOf(prefs).near;
  if (fellOut('near', near)) near = peopleShown.near;
  const seats = pairOf({ near, far: people?.far ?? defaultFar(near) });
  showPeople(seats); // not awaited: no one waits at the clock for a face
  open({ mode: role, online: true, gameId: id, token: secret, link: net.linkFor(id, location.href), stage: 'waiting', people: seats, freshFace: role === 'guest' && !restore && !picked() });
  const session = S;
  const options = {
    transport: net.createPeerTransport({ role, gameId: id, loadPeer }),
    now,
    timers: { setTimeout: (...args) => window.setTimeout(...args), clearTimeout: (timer) => window.clearTimeout(timer) },
    onUpdate: (events) => { if (S === session) handle(events); },
    restore,
    look: { who: near, antics: prefs.antics },
  };
  S.net = role === 'host' ? protocol.createHost({ ...options, terms }) : protocol.createGuest({ ...options, token: secret });
  onStatus();
  writeSave();
}

const termsText = ({ minutes, inc }) => `${minutes} minutes${inc ? `, +${inc} seconds a move` : ', no increment'}`;

function leave() {
  // a lobby joined over a waiting game never had its save, even before it has reconnected
  const kept = !S?.atTable && read('sessionStorage', LOBBY) ? read('sessionStorage', SAVE) : otherSave();
  if (!kept) forget();
  showSetup();
  offerSaved(kept);
}

function lobby(status) {
  const cancel = ['Cancel', leave];
  if (status.stage === 'full') {
    // closing the page a game was started on loses the seat, so that advice is only for before the start
    card('full', {
      title: 'Someone is already at the table',
      body: 'If that is you and the game has not started, close the other page and open the link again. If it has started, carry on in that page.',
      actions: [['New game', leave, true]],
    });
  } else if (status.stage === 'failed') {
    card('failed', {
      title: 'No connection',
      body: status.message,
      actions: [['Retry', () => { if (!otherSave()) forget(); location.reload(); }, true], ['Play the bot', () => { prefs.opponent = 'bot'; syncRadios(); leave(); }]],
    });
  } else if (S.mode === 'host' && status.stage === 'seated') {
    if (cardKey !== 'host-seated') {
      audio.seated();
      document.title = 'Your opponent is seated';
    }
    card('host-seated', { title: 'Your opponent is seated', body: `${termsText(status.terms)}. The clocks start when you say.`, actions: [['Start', () => S.net.start(), true], cancel] });
  } else if (S.mode === 'host') {
    const link = S.link;
    card('host-waiting', {
      title: 'Invite your friend',
      body: 'Waiting for your opponent to open the link. Keep this page open.',
      link,
      note: IP_NOTICE,
      actions: [
        ['Copy link', (el) => navigator.clipboard?.writeText(link).then(() => { el.textContent = 'Copied'; }, () => $('link').select()) ?? $('link').select(), true],
        ...(navigator.share ? [['Share', () => navigator.share({ title: TITLE, url: link }).catch(() => {})]] : []),
        cancel,
      ],
    });
  } else if (status.stage === 'seated') {
    card('guest-seated', { title: 'You are seated', body: 'Waiting for your opponent to start the clocks.', actions: [cancel] });
  } else if (status.terms) {
    card('guest-invite', {
      title: 'Your seat is ready',
      body: `${termsText(status.terms)}. You play ${NAMES[status.seat]}.`,
      actions: [['Sit down', () => S.net.start(), true], cancel],
    });
  } else {
    card('guest-connecting', { title: 'Joining the game', body: 'Connecting to your opponent.', actions: [cancel] });
  }
}

const AT_TABLE = ['live', 'reconnecting', 'absent', 'ruling', 'over'];

// A status change may come with a board that moved without a move event.
function onStatus() {
  const status = S.net.status();
  S.stage = status.stage;
  if (status.seat) S.seat = status.seat;
  if (status.terms) Object.assign(S, { minutes: status.terms.minutes, inc: status.terms.inc });
  if (status.stage !== 'absent') S.keepWaiting = false;
  if (!connected()) {
    cancelAuto();
    if (S.atTable) { cancelPromotion(); apply(controls.reset()); }
  }
  save();
  const st = state();
  if (!AT_TABLE.includes(status.stage) || st.phase === 'setup') return lobby(status);
  if (!S.atTable) {
    S.viewSide = S.seat;
    S.cursor = S.seat === 'w' ? 'e2' : 'e7';
    showTable();
  } else if (status.stage === 'live' && S.over && !st.result) {
    // a new game starts empty; the same moves coming back mean the host refused the result
    const refused = st.history.length > 0 || !S.rematching;
    newRound();
    if (refused) flash('Your opponent had not left. The game continues.', 6000);
  } else {
    hideCard();
    if (boardKey(st) !== S.shown) {
      cancelPromotion();
      apply(controls.reset(true));
      S.look = null;
      S.shown = boardKey(st);
      view.sync(st.board, st.captured);
    }
  }
  mark();
  refresh();
  scheduleAuto();
}

function newRound() {
  clearTimeout(S.resultTimer);
  if ($('result').open) $('result').close();
  apply(controls.reset(true));
  S.round = (S.round ?? 0) + 1;
  Object.assign(S, { over: null, mated: false, rematching: false, viewSide: S.seat, cursor: S.seat === 'w' ? 'e2' : 'e7' });
  view.lowTime('w', false);
  view.lowTime('b', false);
  history = -1;
  showTable();
}

// ---- setup screen

// the face that is lit is in view in its row
function showLit(row) {
  const tile = row.querySelector(':checked')?.parentElement;
  if (tile && row.clientWidth && (tile.offsetLeft < row.scrollLeft || tile.offsetLeft + tile.offsetWidth > row.scrollLeft + row.clientWidth)) row.scrollLeft = tile.offsetLeft - (row.clientWidth - tile.offsetWidth) / 2;
}

function syncRadios() {
  for (const name of ['opponent', 'side', 'minutes', 'inc', 'place', ...SEATS]) {
    // the tile lit is what is on screen, which is not the choice when the choice did not load
    const value = name === 'place' && fellBack(prefs.place) ? placeShown : SEATS.includes(name) && fellOut(name, prefs[name]) ? peopleShown[name] : prefs[name];
    const input = document.querySelector(`input[name="${name}"][value="${CSS.escape(String(value))}"]`);
    if (input) input.checked = true;
    else prefs[name] = document.querySelector(`input[name="${name}"]:checked`).value;
  }
  $('field-side').hidden = prefs.opponent === 'two';
  $('field-place').hidden = prefs.opponent === 'link';
  for (const seat of SEATS) {
    $(`field-${seat}`).hidden = seat === 'far' && prefs.opponent === 'link';
    text($(`field-${seat}`).querySelector('legend'), prefs.opponent === 'two' ? (seat === 'near' ? 'White' : 'Black') : seat === 'near' ? 'You' : 'Opponent');
    showLit(faces(seat));
  }
  $('ip-note').hidden = prefs.opponent !== 'link';
  $('field-turn').hidden = prefs.opponent !== 'two';
  text($('opponent-hint'), prefs.opponent === 'link' ? 'You get a link to send. Your friend opens it on their own device.'
    : prefs.opponent === 'two' ? `You move for White and Black in this window. Play alone or with a friend next to you.${prefs.turn ? ' The view turns to whoever is to move.' : ''}` : '');
}

$('setup').addEventListener('change', (event) => {
  if (!event.target.name) return;
  prefs[event.target.name] = event.target.value;
  if (event.target.name === 'near') prefs.picked = true;
  savePrefs();
  intent += 1; // a link still being made was for the choices as they were
  showPlace(event.target.name === 'place' ? chosenPlace() : setupPlace());
  showPeople(SEATS.includes(event.target.name) ? chosenPeople() : setupPeople()); // tapping one that failed tries again
  syncRadios();
  if (prefs.opponent === 'bot') loadBot();
  readiness();
});

// tapping the tile already lit is a choice too: it may be standing in for one that did not load
$('places').addEventListener('click', ({ target }) => {
  if (target.name !== 'place' || target.value !== placeShown) return;
  if (placeFailed === prefs.place) { prefs.place = placeShown; savePrefs(); }
  audio.setPlace(placeShown); // a sound that would not load is tried again
});

// tapping the face already lit is a choice too: it may be standing in for one that did not load
for (const seat of SEATS) {
  faces(seat).addEventListener('click', ({ target }) => {
    if (target.name === 'near' && !prefs.picked) { prefs.picked = true; savePrefs(); }
    if (target.name !== seat || target.value !== peopleShown?.[seat] || peopleFailed[seat] !== prefs[seat]) return;
    prefs[seat] = target.value;
    peopleFailed[seat] = null;
    savePrefs();
    paintPeople();
  });
}

// a card longer than the window says so
const moreBelow = () => $('setup').classList.toggle('more', $('setup').scrollHeight - $('setup').scrollTop - $('setup').clientHeight > 4);
$('setup').addEventListener('scroll', moreBelow, { passive: true });
const grown = new ResizeObserver(moreBelow);
for (const part of [$('setup'), ...$('setup').querySelectorAll(':scope > *, .pair > *')]) grown.observe(part);

$('setup').onsubmit = (event) => {
  event.preventDefault();
  audio.unlock();
  if ($('start').disabled) return;
  const minutes = Number(prefs.minutes);
  const inc = Number(prefs.inc);
  const seat = prefs.side === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : prefs.side;
  if (prefs.opponent === 'link') connect('host', { terms: { minutes, inc, hostSide: seat } });
  else if (prefs.opponent === 'two') startLocal({ mode: 'two', seat: null, minutes, inc });
  else startLocal({ mode: 'bot', seat, minutes, inc });
};

$('rematch').onclick = () => {
  audio.unlock();
  if (S.online) {
    S.rematching = true;
    $('rematch').disabled = true;
    text($('rematch'), 'Waiting for your opponent');
    S.net.rematch();
    return;
  }
  const { mode, seat, minutes, inc } = S;
  startLocal({ mode, seat: seat && other(seat), minutes, inc }); // colours swap, as over the board
};
$('new-game').onclick = leave;

// ---- an invitation

function invite(gameId, asked = false) {
  card(`join-${gameId}`, {
    title: 'You have been invited',
    body: 'A game of chess is waiting for you.',
    note: IP_NOTICE,
    actions: [
      ['Join the table', (el) => {
        // the same question as for a link pasted over a game, asked once
        if (!asked && read('sessionStorage', SAVE) && !confirm('Leave your current game and join the new one?')) return;
        el.disabled = true;
        connect('guest', { gameId });
      }, true],
      ['Not now', () => {
        showSetup();
        offerSaved(read('sessionStorage', SAVE));
      }],
    ],
  });
  const face = joinFace();
  $('card-face').hidden = false;
  $('card-face').querySelector(`input[value="${face}"]`).checked = true;
  showLit($('card-face').querySelector('.faces'));
  showPeople({ near: face, far: defaultFar(face) });
}

// a challenge link pasted into a tab that already has the game open
addEventListener('hashchange', () => {
  const id = idFrom(location.hash);
  if (!id || id === S?.gameId || viewFailed) return;
  const playing = S ? !S.over : !!read('sessionStorage', SAVE);
  if (playing && !confirm('Leave your current game and join the new one?')) {
    window.history.replaceState(null, '', location.pathname + location.search);
    return;
  }
  // the game being left stays saved until the new one starts; a finished one is done with
  if (S?.over) forget();
  else writeSave();
  dispose();
  if (view) showStart();
  invite(id, playing);
});

// ---- boot

syncRadios();
syncPrefControls();
audio.away = document.visibilityState === 'hidden';
readiness();

if (!viewFailed) {
  if (linked && !(online && linked === saved.gameId)) invite(linked);
  else offerSaved(saved);
}
if (prefs.opponent === 'bot') loadBot(); // behind the setup screen
