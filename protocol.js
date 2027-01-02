// Online play: message checks, sync and rulings. The host is the arbiter.
// Each side sends the time it has left, never timestamps, so the two clocks need no common base.
import { createAntics } from './antics.js';
import { PEOPLE } from './catalog.js';
import { createGame } from './game.js';

const TICK_MS = 100;
const PING_MS = 2000;
const SILENT_MS = 6000;
const GRACE_MS = 60000;
const CLAIM_GAP_MS = 50000; // a host page gone this long believes the guest's claim of the game
const CLOCK_DRIFT_MS = 3000;
const HIT_GAP_MS = 3000; // the most often a strike by one side is shown from the wire
const MAX_TEXT = 16384;
const other = (side) => (side === 'w' ? 'b' : 'w');

const int = (max) => (v) => Number.isInteger(v) && v >= 0 && v <= max;
const time = int(1e8);
const count = int(1e9);
const oneOf = (...list) => (v) => list.includes(v);
const match = (re) => (v) => typeof v === 'string' && re.test(v);
const side = oneOf('w', 'b');
const winner = oneOf('w', 'b', null);
const bool = oneOf(true, false);
const square = match(/^[a-h][1-8]$/);
const reason = match(/^[a-z]{1,20}$/);
const id = match(/^[a-z0-9_]{1,24}$/);
const personOf = (who) => PEOPLE.find((person) => person.id === who);
const shape = (required, optional = {}) => (o) =>
  o !== null && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).every((k) => Object.hasOwn(required, k) || Object.hasOwn(optional, k)) &&
  Object.entries(required).every(([k, ok]) => Object.hasOwn(o, k) && ok(o[k])) &&
  Object.entries(optional).every(([k, ok]) => !Object.hasOwn(o, k) || ok(o[k]));

const minutes = (v) => Number.isFinite(v) && v > 0 && v <= 180;
const inc = int(180);
const uci = match(/^[a-h][1-8][a-h][1-8][qrbn]?$/);
const result = shape({ winner, reason });
const snapshot = shape({
  v: oneOf(1),
  minutes,
  inc,
  moves: (v) => Array.isArray(v) && v.length <= 1200 && v.every(uci),
  fen: match(/^[\w/ -]{1,100}$/),
  ms: shape({ w: time, b: time }),
  phase: oneOf('setup', 'think', 'press', 'over'),
  offer: winner,
  offered: shape({ w: bool, b: bool }),
  result: (v) => v === null || result(v),
});

const envelope = { v: oneOf(1), game: int(1e6), seq: count, t: () => true };
const message = (required = {}, optional) => shape({ ...envelope, ...required }, optional);
const MESSAGES = {
  hello: message({ token: match(/^[\w-]{1,64}$/) }, { state: snapshot }),
  welcome: message({ terms: shape({ minutes, inc, hostSide: side }), seat: side }),
  full: message(),
  ready: message(),
  start: message(),
  move: message({ from: square, to: square, ms: time }, { promotion: oneOf('q', 'r', 'b', 'n') }),
  press: message({ ms: time }),
  offer: message(),
  answer: message({ yes: bool }),
  claim: message(),
  resign: message(),
  flag: message(),
  over: message({ result: winner, reason }),
  rematch: message(),
  state: message({ state: snapshot, ack: count, hostSide: side }),
  ping: message({ id: count }),
  pong: message({ id: count }),
  // who sits there and whether slaps are on. A message of its own: a page
  // that does not know it counts it as one bad one and plays on, where a new field would lock it out.
  look: message({ who: id }, { antics: bool }),
  // `seen` is the last ping received, so one held up on the way is known by its age
  antic: message({ kind: oneOf('slap', 'punch'), seen: count }, { side }),
};
// These carry the current sequence number (or none) instead of taking the next one.
const UNNUMBERED = new Set(['hello', 'welcome', 'full', 'ping', 'pong', 'look', 'antic']);

export function parse(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return null;
  try {
    const m = JSON.parse(text);
    return typeof m?.t === 'string' && Object.hasOwn(MESSAGES, m.t) && MESSAGES[m.t](m) ? m : null;
  } catch {
    return null;
  }
}

export const createHost = (options) => endpoint('host', options);
export const createGuest = (options) => endpoint('guest', options);

// `restore` is what snapshot() returned before a refresh. `wall` is time that survives one.
// `look` is {who, antics} for the person at this device; without it neither is ever sent.
function endpoint(role, { transport, terms, token: guestToken, look, now, wall = Date.now, timers, onUpdate = () => {}, restore }) {
  const { setTimeout, clearTimeout } = timers;
  const host = role === 'host';
  const saved = restore?.role === role ? restore : null;
  let control = saved?.terms ?? terms ?? null; // {minutes, inc}
  let hostSide = saved?.hostSide ?? terms?.hostSide ?? 'w';
  let gameNo = saved?.game ?? 1;
  let token = host ? saved?.token ?? null : guestToken;
  let ready = saved?.ready ?? false;
  let grace = saved?.grace ?? GRACE_MS; // what is left of the absent opponent's allowance
  let welcomed = !host && Boolean(saved?.terms);
  let confirmed = saved?.confirmed ?? false; // guest: the result may be shown
  let restored = Boolean(saved); // no contact since the refresh
  const away = saved?.at === undefined ? 0 : Math.max(0, wall() - saved.at); // how long the page was gone
  let quiet = 0; // guest: the longest silence since the host's last clock reading
  let connected = false;
  let lostAt = null;
  let lastRx = now();
  let lastPing = now();
  let tick = now(); // when our own timer last ran
  let outSeq = 0;
  let lastIn = 0;
  let awaiting = false; // guest: hello sent, welcome not yet here
  let ruling = false; // guest: out of time, waiting for the host
  let told = false; // an 'over' event has been delivered
  let wantMine = false;
  let wantTheirs = false;
  let full = false;
  let failed = null;
  let bad = 0;
  let pingId = 0;
  const pings = new Map();
  let rtts = [];
  let mine = look ? { who: look.who, antics: look.antics === true } : null;
  let theirs = null; // {who, antics}: kept over a lost link, so the face does not change back
  let heard = false; // they have sent theirs on this link, so they can take ours, and strikes
  let changed = false; // their face has changed once on this link
  let handOut = false; // a hand is held out for a draw on this screen
  let peerPing = 0;
  const rules = createAntics({ now, random: Math.random });
  const struck = { w: -Infinity, b: -Infinity }; // guest: when each side last struck
  let out = [];
  let moved = false; // the board changed without a move event
  let lastKey = '';
  let timer;
  let disposed = false;

  const seat = () => (host ? hostSide : other(hostSide));
  const started = () => game.peek().phase !== 'setup';
  const finished = () => Boolean(game.peek().result) && (host || confirmed);
  const graceLeft = () => Math.max(0, grace - (lostAt === null ? 0 : now() - lostAt));
  // Allowance for a message still on its way: the median round trip, capped, plus 100 ms.
  const allowance = () => Math.min([...rtts].sort((a, b) => a - b)[rtts.length >> 1] ?? 0, 500) + 100;
  // 'over' is announced by flush(), once it is final for this side.
  const emit = (events) => out.push(...events.filter((e) => e.type !== 'over'));

  function makeGame() {
    const g = createGame({ minutes: control?.minutes ?? 5, inc: control?.inc ?? 0, now: now() });
    if (host) g.setGrace(other(hostSide), allowance());
    else {
      // only the host's word ends an online game
      g.setGrace('w', Infinity);
      g.setGrace('b', Infinity);
    }
    return g;
  }
  let game = makeGame();
  if (saved?.state && game.load(saved.state, now()) !== null && started() && !game.peek().result) {
    game.pause(now());
    lostAt = now();
  }

  function send(t, fields = {}, via = transport) {
    const seq = !UNNUMBERED.has(t) ? ++outSeq : t === 'hello' || t === 'welcome' ? outSeq : 0;
    via.send(JSON.stringify({ v: 1, game: gameNo, seq, t, ...fields }));
  }
  const sendState = () => send('state', { state: game.snapshot(now()), ack: lastIn, hostSide });
  const sendHello = () => {
    awaiting = true;
    send('hello', { token, ...(started() && { state: game.snapshot(now()) }) });
  };
  function ping() {
    lastPing = now();
    if (pings.size >= 10) pings.delete(pings.keys().next().value);
    pings.set(++pingId, lastPing);
    send('ping', { id: pingId });
  }

  // ---- the person across the table, and play-fighting. None of it can reach the game.

  function takeLook(m) {
    if (!mine) return;
    const first = !heard;
    heard = true;
    const who = personOf(m.who)?.id ?? null;
    let next = first && !(theirs && started()) ? who : theirs.who;
    // later on only one correction before the start, so nobody can keep the other side loading people
    if (first) changed = false;
    else if (who !== next && !changed && !started()) {
      next = who;
      changed = true;
    }
    const antics = m.antics === true;
    const news = first || next !== theirs.who || antics !== theirs.antics;
    theirs = { who: next, antics };
    if (news) out.push({ type: 'look' });
    if (host && first) send('look', mine); // only ever in answer
  }

  const live = () => connected && !failed && !ruling && !game.peek().result && ['think', 'press'].includes(game.peek().phase);
  // both want it, and neither face was made from a photo
  const fair = () => heard && theirs.antics && mine.antics && [mine.who, theirs.who].every((who) => personOf(who)?.photo === false);
  const late = (m) => !pings.has(m.seen) || now() - pings.get(m.seen) >= SILENT_MS;

  // Host: the one judge of a strike, its own included.
  function strike(striker, kind) {
    if (handOut || !live() || !fair() || !rules.strike(striker, kind, { live: true, on: true, peerOn: true, photo: false, mode: 'host' }).ok) return false;
    send('antic', { kind, side: striker, seen: peerPing });
    out.push({ type: 'antic', side: striker, kind });
    return true;
  }

  function newMatch(number, color) {
    gameNo = number;
    hostSide = color;
    game = makeGame();
    told = confirmed = ruling = wantMine = wantTheirs = false;
    ready = true;
    grace = GRACE_MS;
  }

  function lose(at) {
    if (!connected) return;
    connected = false;
    awaiting = ruling = false;
    if (!started() || game.peek().result) return;
    const t = now();
    // a page that slept was the one away: its silence is not charged to the opponent
    const slept = t - tick >= SILENT_MS / 2;
    lostAt = slept ? t : at;
    let from = at;
    if (host && !slept && game.peek().side !== hostSide) {
      // a silent guest is paid back only out of its allowance; after that its clock runs on
      if (grace <= 0) return;
      from = Math.max(at, t - grace);
    }
    // stop both clocks and give back what ran since `from`
    emit(game.pause(t, from));
  }

  function back() {
    connected = true;
    lastRx = now();
    if (lostAt !== null) grace = graceLeft();
    lostAt = null;
    emit(game.resume(now()));
  }

  // Host: a move or press from the guest, with the time it says it has left.
  function guestPlays(action, claimed) {
    const t = now();
    const g = other(hostSide);
    emit(game.tick(t));
    const st = game.state(t);
    if (st.side !== g) return;
    const allowed = action.type === 'press'
      ? st.phase === 'press'
      : st.legal.some((m) => m.from === action.from && m.to === action.to && (!m.promotion || m.promotion === action.promotion));
    if (!allowed) return;
    const accepted = Math.min(claimed, Math.floor(game.left(g, t) + allowance()));
    game.setClock(g, Math.max(0, accepted), t);
    emit(accepted > 0 ? game.act(g, action, t).events : game.forfeit(t, g, 'flag'));
  }

  // Host: take over at most the one move and press the guest made that never arrived.
  function adopt(theirs) {
    if (!theirs || !started() || game.peek().result) return;
    const g = other(hostSide);
    const mine = game.snapshot(now());
    const claim = theirs.result;
    // the guest's word that the host left counts only if the host's own save shows it
    if (claim?.reason === 'abandoned' && claim.winner !== hostSide && restored && away >= CLAIM_GAP_MS) {
      emit(game.forfeit(now(), hostSide, 'abandoned'));
      return;
    }
    if (mine.moves.some((m, i) => theirs.moves[i] !== m)) return;
    const extra = theirs.moves.length - mine.moves.length;
    const pressed = theirs.phase === 'think';
    const claimed = theirs.ms[g] - (pressed ? mine.inc * 1000 : 0);
    if (extra === 1 && mine.phase === 'think') {
      const m = theirs.moves.at(-1);
      guestPlays({ type: 'move', from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] }, claimed);
      if (pressed) guestPlays({ type: 'press' }, claimed);
    } else if (extra === 0 && mine.phase === 'press' && pressed) {
      guestPlays({ type: 'press' }, claimed);
    }
  }

  function maybeRematch() {
    if (!wantMine || !wantTheirs || !connected) return;
    newMatch(gameNo + 1, other(hostSide));
    game.start(now());
    send('start');
    sendState();
  }

  // A rematch tapped while the link was down never arrived: say it again.
  function wishAgain() {
    if (wantMine) send('rematch');
    if (host) maybeRematch();
  }

  function fromGuest(m, link) {
    const t = now();
    if (m.t === 'hello') {
      // the link stays open: closing it at once could lose the reply, so the other side closes it
      if (token && m.token !== token) {
        // before play, a visitor who has gone gives up the seat
        if (started() || connected) return send('full', {}, link ?? transport);
        ready = false;
      }
      // somebody new in an empty seat brings their own face, or none
      if (m.token !== token && theirs) {
        theirs = null;
        out.push({ type: 'look' });
      }
      heard = false;
      peerPing = 0;
      token = m.token;
      link?.accept();
      lastIn = link ? m.seq : Math.max(lastIn, m.seq);
      bad = 0;
      if (!connected) back();
      lastRx = t;
      if (m.game === gameNo) adopt(m.state);
      restored = false;
      send('welcome', { terms: { minutes: control.minutes, inc: control.inc, hostSide }, seat: other(hostSide) });
      sendState();
      ping();
      wishAgain();
      return;
    }
    // only the seated connection gets here without a link, so it is simply back
    if (!connected) {
      if (!token) return;
      back();
      sendState();
      wishAgain();
    }
    lastRx = t;
    if (m.t === 'ping') {
      peerPing = m.id;
      return send('pong', { id: m.id });
    }
    if (m.t === 'look') return takeLook(m);
    if (m.t === 'antic') {
      // the side is the connection's: a message that names one is not a guest's
      if (m.side === undefined && m.game === gameNo && !late(m)) strike(other(hostSide), m.kind);
      return;
    }
    if (m.t === 'pong') {
      if (pings.has(m.id)) rtts = [...rtts.slice(-4), t - pings.get(m.id)];
      game.setGrace(other(hostSide), allowance());
      return;
    }
    if (UNNUMBERED.has(m.t) || m.t === 'state' || m.seq <= lastIn) return;
    const gap = m.seq > lastIn + 1;
    lastIn = m.seq;
    // something is missing or from another game: say how things stand instead
    if (gap || m.game !== gameNo) return sendState();
    const g = other(hostSide);
    switch (m.t) {
      case 'ready':
        if (!started()) ready = true;
        break;
      case 'move':
        guestPlays({ type: 'move', from: m.from, to: m.to, promotion: m.promotion }, m.ms);
        break;
      case 'press':
        guestPlays({ type: 'press' }, m.ms);
        break;
      case 'offer':
      case 'claim':
      case 'resign':
      case 'answer':
        emit(game.act(g, { type: m.t, yes: m.yes }, t).events);
        break;
      case 'flag':
        if (game.peek().side === g && ['think', 'press'].includes(game.peek().phase)) {
          game.setClock(g, 0, t);
          emit(game.forfeit(t, g, 'flag'));
        }
        break;
      case 'rematch':
        if (game.peek().result) {
          wantTheirs = true;
          maybeRematch();
        }
        break;
      default:
        return;
    }
    sendState();
  }

  function adoptState(m) {
    if (m.game < gameNo) return;
    if (m.game > gameNo) newMatch(m.game, m.hostSide);
    hostSide = m.hostSide;
    const changed = game.load(m.state, now());
    if (changed === null) return;
    moved ||= changed;
    ruling = false;
    confirmed = Boolean(m.state.result);
    if (!confirmed) told = wantMine = false; // a withdrawn result takes its rematch wish along
    ready ||= started();
  }

  function fromHost(m) {
    const t = now();
    quiet = Math.max(quiet, t - lastRx);
    lastRx = t;
    if (m.t === 'pong') return;
    if (m.t === 'full') {
      full = true;
      connected = false;
      transport.close();
      return;
    }
    // traffic is back on the same connection: ask where things stand
    if (!connected && welcomed && m.t !== 'welcome' && (m.t === 'ping' || !awaiting)) sendHello();
    if (m.t === 'ping') {
      peerPing = m.id;
      return send('pong', { id: m.id });
    }
    if (m.t === 'welcome') {
      if (!awaiting) return;
      awaiting = false;
      lastIn = m.seq;
      control = { minutes: m.terms.minutes, inc: m.terms.inc };
      if (m.game !== gameNo) newMatch(m.game, m.terms.hostSide);
      else {
        hostSide = m.terms.hostSide;
        if (!started()) game = makeGame();
      }
      welcomed = true;
      back();
      heard = false;
      peerPing = 0;
      if (mine) send('look', mine);
      ping(); // the host marks its strikes with our latest, so it needs one at once
      if (ready && !started()) send('ready');
      wishAgain();
      return;
    }
    if (awaiting) return;
    if (m.t === 'look') return takeLook(m);
    if (m.t === 'antic') {
      if (m.side && m.game === gameNo && live() && fair() && !late(m) && t - struck[m.side] >= HIT_GAP_MS) {
        struck[m.side] = t;
        out.push({ type: 'antic', side: m.side, kind: m.kind });
      }
      return;
    }
    if (m.seq <= lastIn) return;
    if (m.t === 'state') {
      lastIn = m.seq;
      // older than something we sent: a newer one follows. A finished game is final either way.
      if (m.ack >= outSeq || m.state.result) adoptState(m);
      return;
    }
    if (m.seq > lastIn + 1) return sendHello();
    lastIn = m.seq;
    if (m.t === 'start' && m.game === gameNo + 1) newMatch(m.game, other(hostSide));
    if (m.game !== gameNo) return;
    const h = hostSide;
    switch (m.t) {
      case 'start':
        emit(game.start(t));
        break;
      case 'move':
      case 'press': {
        if (game.peek().side !== h || game.peek().result) return;
        // only time the host should not have is suspect, and a stalled link explains as much as it lasted
        if (m.ms - game.left(h, t) > CLOCK_DRIFT_MS + Math.max(0, quiet - PING_MS)) {
          failed = 'Clocks disagree';
          emit(game.pause(t));
          connected = false;
          transport.close();
          return;
        }
        quiet = 0;
        game.setClock(h, m.ms, t);
        const action = m.t === 'press' ? { type: 'press' } : { type: 'move', from: m.from, to: m.to, promotion: m.promotion };
        emit(game.act(h, action, t).events);
        break;
      }
      case 'offer':
        emit(game.act(h, { type: 'offer' }, t).events);
        break;
      case 'answer':
        if (m.yes) emit([{ type: 'answer', side: h, yes: true }]);
        else emit(game.act(h, { type: 'answer', yes: false }, t).events);
        break;
      case 'over': {
        const r = game.peek().result;
        if (r?.winner !== m.result || r?.reason !== m.reason) game.end(t, m.result, m.reason);
        confirmed = true;
        break;
      }
      case 'rematch':
        wantTheirs = true;
        break;
      default:
    }
  }

  function status() {
    const peek = game.peek();
    const stage = failed ? 'failed'
      : full ? 'full'
      : finished() ? 'over'
      : lostAt !== null ? (graceLeft() <= 0 ? 'absent' : 'reconnecting')
      : !host && !welcomed ? 'waiting'
      : ruling || peek.result ? 'ruling'
      : peek.phase !== 'setup' ? 'live'
      : ready && connected ? 'seated' : 'waiting';
    const text = failed
      ?? (full ? 'This game already has two players'
        : stage === 'reconnecting' ? 'Opponent disconnected, reconnecting'
        : stage === 'absent' ? 'Opponent has not returned'
        : wantTheirs ? 'Opponent wants a rematch' : null);
    return {
      stage,
      ...((host || welcomed) && { seat: seat(), terms: { minutes: control.minutes, inc: control.inc, hostSide } }),
      ...((stage === 'reconnecting' || stage === 'absent') && { graceMs: graceLeft() }),
      ...(heard && { peerLook: { ...theirs } }),
      ...(text && { message: text }),
    };
  }

  function flush() {
    const { result: r } = game.peek();
    if (finished() && !told) {
      told = true;
      out.push({ type: 'over', result: { ...r } });
      if (host && connected) send('over', { result: r.winner, reason: r.reason });
    }
    const s = status();
    const key = `${s.stage}|${s.message}|${s.seat}`;
    if (key !== lastKey || moved) out.push({ type: 'status' });
    lastKey = key;
    moved = false;
    if (!out.length) return;
    const events = out;
    out = [];
    onUpdate(events);
  }

  // The flag, low-time warnings and the guest's freeze at zero.
  function check() {
    const t = now();
    const before = game.peek().result;
    emit(game.tick(t));
    const { phase, paused, side: mover, result: r } = game.peek();
    if (host) {
      if (!before && r && connected) sendState();
    } else if (connected && !ruling && !paused && (phase === 'think' || phase === 'press') && mover === seat() && game.left(mover, t) <= 0) {
      ruling = true;
      send('flag');
    }
  }

  function loop() {
    const t = now();
    if (t - lastPing >= PING_MS) {
      ping();
      if (awaiting) sendHello(); // until the welcome arrives
    }
    if ((connected || awaiting) && t - lastRx >= SILENT_MS) {
      lose(lastRx);
      // a dead connection may never report that it closed: the guest dials a new one
      if (!host) {
        lastRx = t;
        transport.drop?.();
      }
    }
    check();
    flush();
    tick = t;
    if (!disposed) timer = setTimeout(loop, TICK_MS);
  }

  // Host: apply at once and tell the guest.
  function hostAct(action) {
    const t = now();
    const ms = Math.max(0, Math.floor(game.left(hostSide, t)));
    const r = game.act(hostSide, action, t);
    emit(r.events);
    if (r.ok) {
      const { move } = r.events.find((e) => e.type === 'move') ?? {};
      if (move) send('move', { from: move.from, to: move.to, ms, ...(move.promotion && { promotion: move.promotion }) });
      else if (action.type === 'press') send('press', { ms });
      else if (action.type === 'offer') send('offer');
      else if (action.type === 'answer') send('answer', { yes: action.yes === true });
    }
    if (r.ok || r.events.length) sendState();
    return r.ok;
  }

  // Guest: moves and presses show at once; anything that ends the game waits for the host.
  function guestAct(action) {
    const t = now();
    const me = seat();
    const st = game.state(t);
    if (action.type === 'resign' || (action.type === 'claim' && st.claimable && st.side === me) || (action.type === 'answer' && action.yes && st.offer && st.offer !== me)) {
      send(action.type, action.type === 'answer' ? { yes: true } : {});
      return true;
    }
    if (action.type === 'claim' || (action.type === 'answer' && action.yes)) return false;
    const ms = Math.floor(game.left(me, t));
    if (ms <= 0) return false;
    const r = game.act(me, action, t);
    emit(r.events);
    if (!r.ok) return false;
    const { move } = r.events.find((e) => e.type === 'move') ?? {};
    if (move) send('move', { from: move.from, to: move.to, ms, ...(move.promotion && { promotion: move.promotion }) });
    else if (action.type === 'press') send('press', { ms });
    else if (action.type === 'offer') send('offer');
    else send('answer', { yes: false });
    return true;
  }

  transport.onMessage = (text, link) => {
    const m = parse(text);
    if (!m) {
      if (link) link.close();
      else if (++bad >= 5) {
        bad = 0;
        if (!host) failed = 'The other side sent invalid data';
        lose(lastRx);
        if (host && transport.drop) transport.drop();
        else transport.close();
      }
    } else if (!link || m.t === 'hello') {
      // a page that slept may read its mail before its timer runs: notice the silence first
      if (connected && now() - lastRx >= SILENT_MS) lose(lastRx);
      if (host) {
        check(); // a throttled host still rules on time when anything arrives
        fromGuest(m, link);
      } else fromHost(m);
    }
    flush();
  };
  transport.onStatus = (s) => {
    if (s === 'open' && !host) {
      lastRx = now();
      sendHello();
    } else if (s === 'closed') {
      lose(lastRx);
    } else if (s === 'failed' && !connected && !started()) {
      failed = 'Could not connect directly. Some office or mobile networks block this. Try another network or play the bot.';
      transport.close();
    }
    flush();
  };
  timer = setTimeout(loop, TICK_MS);

  return {
    // Events arrive through onUpdate only, so `events` here is always empty.
    act(action) {
      const available = connected && started() && !ruling && !game.peek().result;
      const ok = available && (host ? hostAct(action) : guestAct(action));
      flush();
      return { ok, events: [], ...(!ok && { error: available ? `${action.type} not allowed` : 'not available' }) };
    },
    // Host: start the clocks. Guest: sit down.
    start() {
      if (started()) return;
      if (host) {
        if (ready && connected) {
          game.start(now());
          send('start');
          sendState();
        }
      } else if (welcomed && !ready) {
        ready = true;
        send('ready');
      }
      flush();
    },
    rematch() {
      if (!finished()) return;
      wantMine = true;
      send('rematch');
      if (host) maybeRematch();
      flush();
    },
    claimWin() {
      if (status().stage !== 'absent') return;
      emit(game.forfeit(now(), other(seat()), 'abandoned'));
      if (!host) confirmed = true;
      flush();
    },
    status,
    // my own face or setting changed
    setLook(patch) {
      if (!mine) return;
      mine = { ...mine, ...patch };
      if (heard && connected) send('look', mine);
    },
    // the offer outlives the hand (the offerer may move on), so only the screen knows it is out
    handOut(on) { handOut = on; },
    // Slap or punch. The host rules on it; both sides then get an 'antic' event.
    antic(kind) {
      let ok;
      if (host) ok = strike(hostSide, kind);
      else {
        ok = live() && fair();
        if (ok) send('antic', { kind, seen: peerPing });
      }
      flush();
      return ok;
    },
    state(t = now()) {
      const s = game.state(t);
      if (!host && (ruling || (s.result && !confirmed))) return { ...s, phase: 'ruling', result: null, legal: [] };
      return s;
    },
    snapshot: () => ({
      role,
      game: gameNo,
      hostSide,
      terms: control && { minutes: control.minutes, inc: control.inc },
      token,
      ready,
      confirmed,
      grace: graceLeft(),
      at: wall() - (restored ? away : 0),
      state: game.snapshot(now()),
    }),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      transport.onMessage = null;
      transport.onStatus = null;
      transport.close();
    },
  };
}
