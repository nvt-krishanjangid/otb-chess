// The computer opponent: engine worker, move choice, pacing, draw answers and a fallback search.
// The engine analyses at full strength; chooseMove() makes the mistakes, the way a club player would.
// Everything that moves the bot along is a timer, so a hidden tab cannot freeze it.
import { Chess } from './vendor/chess.js';

const LOAD_MS = 15000;
const MOVETIME = 200;
const PIECE = 200; // material at stake that nobody overlooks with time to think
// Centipawns a choice aims to give away. The few lines on offer are closer together than this,
// so the realised average is about 60 (tools/calibrate.mjs).
const MEAN_LOSS = 200;
const SLICE_MS = 5;
const FILES = 'abcdefgh';
const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// `onFallback(on)` hears when the engine is given up, and when it is running (again).
export function createBot({ createWorker, random, setTimeout, clearTimeout, now, onFallback }) {
  let reported = null;
  const report = (on) => {
    if (on !== reported) onFallback?.((reported = on));
  };
  let worker = null; // null once the engine is given up: the fallback plays
  let loaded = false;
  let loadTimer;
  let failures = 0;
  let searching = null; // the search the engine is running; UCI has no request ids
  let wanted = null; // the next search, held until the engine is free
  let waiting = null; // where the current turn's reply goes
  let turnId = 0;
  let job = null;
  let offer = null;
  let current = null;
  let score = 0; // centipawns from the bot's side, as of its last search
  let settleReady;
  const ready = new Promise((resolve) => { settleReady = resolve; });
  const timers = new Set();

  function later(fn, ms) {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  }

  function drop() {
    clearTimeout(loadTimer);
    worker?.terminate();
    worker = null;
    loaded = false;
    searching = null;
  }

  function boot() {
    drop();
    try {
      const w = createWorker();
      worker = w;
      w.onmessage = (e) => {
        if (w === worker) String(e.data).split('\n').forEach(read);
      };
      w.onerror = () => {
        if (w === worker) fail();
      };
      loadTimer = setTimeout(fail, LOAD_MS);
      w.postMessage('uci');
    } catch {
      drop();
      settleReady({ fallback: true });
      report(true);
    }
  }

  // One restart per game; the second failure hands the rest of it to the fallback.
  function fail() {
    drop();
    if (++failures < 2) boot();
    else {
      settleReady({ fallback: true });
      report(true);
    }
    answer(null);
  }

  function read(line) {
    if (line === 'uciok') {
      for (const cmd of ['setoption name MultiPV value 8', 'setoption name Hash value 16', 'isready']) {
        worker.postMessage(cmd);
      }
    } else if (line === 'readyok') {
      clearTimeout(loadTimer);
      loaded = true;
      settleReady({ fallback: false });
      report(false);
      flush();
    } else if (line.startsWith('info ') && searching) {
      readInfo(line, searching.lines);
    } else if (line.startsWith('bestmove')) {
      const done = searching;
      searching = null;
      if (done?.id === turnId) answer(line.split(' ')[1], done.lines);
      flush();
    }
  }

  function flush() {
    if (!loaded || searching || !wanted) return;
    searching = { id: wanted.id, lines: [] };
    worker.postMessage(wanted.position);
    worker.postMessage(`go movetime ${wanted.movetime}`);
    wanted = null;
  }

  function answer(reply, lines) {
    const w = waiting;
    waiting = null;
    if (!w || w.id !== turnId) return;
    clearTimeout(w.deadline);
    w.done(reply, lines);
  }

  function search(moves, movetime, done) {
    wanted = { id: turnId, movetime, position: `position startpos${moves.length ? ` moves ${moves.join(' ')}` : ''}` };
    waiting = {
      id: turnId,
      done,
      deadline: later(() => {
        // A search that never answers is a dead engine; one still loading is only slow.
        if (searching) fail();
        else {
          wanted = null;
          answer(null);
        }
      }, movetime + 1000),
    };
    flush();
  }

  // Scores every move by the material it leaves, then chooses as for the engine but never slipping.
  // Uses chess.js 1.4.0 internals (_moves, _makeMove), which are far faster than the public API.
  function fallback(context, done) {
    const chess = new Chess(context.fen);
    const moves = chess._moves();
    let material = 0;
    for (const p of chess.board().flat()) if (p) material += (p.color === chess.turn() ? 1 : -1) * VALUE[p.type];
    const lines = [];
    let i = 0;
    const slice = () => {
      const t0 = now();
      do {
        const m = moves[i++];
        const wins = outcome(chess, m);
        const squares = placed(m.promotion ?? m.piece, m.color, m.to) - placed(m.piece, m.color, m.from);
        const value = Number.isFinite(wins) ? material + wins + squares / 2 + random() * 20 : Math.sign(wins) * 99900;
        lines.push({ uci: internalUci(m), score: value });
      } while (i < moves.length && now() - t0 < SLICE_MS);
      if (i < moves.length) return void later(slice, 0);
      lines.sort((a, b) => b.score - a.score);
      done(chooseMove({ ...context, lines: lines.slice(0, 8), random: () => 0.999, mean: 0 }));
    };
    slice();
  }

  function choose(snap, st, done) {
    const left = st.clock[st.side];
    if (st.legal.length === 1) return done({ uci: uciOf(st.legal[0]), score, obvious: true });
    const context = { fen: snap.fen, left, random, moves: snap.moves, takenOn: st.lastMove?.captured ? st.lastMove.to : undefined };
    if (!worker) return fallback(context, done);
    search(snap.moves, clamp(Math.floor(left * 0.05), 10, MOVETIME), (reply, lines) => {
      if (st.legal.some((m) => uciOf(m) === reply)) {
        const known = lines.filter(Boolean);
        return done(chooseMove({ ...context, lines: known }) ?? chooseMove({ ...context, lines: [{ uci: reply, score }] }));
      }
      if (reply !== null) fail();
      fallback(context, done);
    });
  }

  // Decided after the move: obvious ones come quickly, the rest scale with the time control.
  function pace(st, snap, choice) {
    const left = st.clock[st.side];
    let t = 400 + random() * 700; // obvious: under 1.2 s including the search
    if (!choice.obvious) {
      const scale = ((snap.minutes * 60 + 40 * snap.inc) / 300) * clamp(left / (0.4 * snap.minutes * 60000), 0.3, 1);
      const opening = Number(snap.fen.split(' ')[5]) <= 8;
      const [lo, hi] = opening ? [500, 2500] : choice.complex && random() < 0.15 ? [6000, 12000] : [1500, 6000];
      t = (lo + random() * (hi - lo)) * scale;
    }
    if (left < 5000) t = clamp(t, 150, 500);
    else if (left < 20000) t = clamp(t, 250, 1200);
    return Math.min(t, left * 0.15);
  }

  function stopTurn() {
    turnId++;
    timers.forEach(clearTimeout);
    timers.clear();
    wanted = null;
    waiting = null;
    if (searching && !searching.stopped) {
      searching.stopped = true;
      worker.postMessage('stop');
    }
  }

  function cancel() {
    stopTurn();
    if (offer) clearTimeout(offer.timer);
    offer = null;
    job = null;
  }

  function newGame(game) {
    cancel();
    current = game;
    failures = 0;
    score = 0;
    if (!worker) boot();
  }

  function turn(game, side, act) {
    const st = game.state(now());
    if (st.side !== side || (st.phase !== 'think' && st.phase !== 'press')) return;
    if (game !== current) newGame(game);
    const snap = game.snapshot(now());
    const key = `${snap.moves.length}:${st.phase}`;
    if (job?.game === game && job.key === key) return;
    stopTurn();
    const run = (job = { game, key });
    const id = turnId;
    const done = () => {
      if (job === run) job = null;
    };
    const left = st.clock[side];

    // The hand takes its own time: claim or press once the piece has been set down.
    const press = (handMs) => later(() => {
      const s = game.state(now());
      act({ type: s.claimable && score <= 0 ? 'claim' : 'press' });
      done();
    }, Math.max(120, Math.min(handMs, game.state(now()).clock[side] * 0.05)));

    if (st.phase === 'press') return void press(650);
    if (st.claimable && score <= 0) {
      return void later(() => {
        act({ type: 'claim' });
        done();
      }, Math.min(500, left * 0.05));
    }

    const started = now();
    choose(snap, st, (choice) => {
      score = choice.score;
      const move = st.legal.find((m) => uciOf(m) === choice.uci);
      const wait = pace(st, snap, choice) - (now() - started);
      later(() => {
        offer?.fire(); // a pending offer is answered before the move would lapse it
        if (id !== turnId) return;
        const piece = st.board.find((p) => p.square === move.from).type;
        const castles = piece === 'k' && Math.abs(FILES.indexOf(move.from[0]) - FILES.indexOf(move.to[0])) === 2;
        run.key = `${snap.moves.length + 1}:press`;
        act({ type: 'move', from: move.from, to: move.to, ...(move.promotion && { promotion: move.promotion }) });
        if (id !== turnId) return; // act() started another turn or cancelled this one
        const s = game.state(now());
        if (s.phase !== 'press' || s.side !== side) return done();
        press(move.captured || move.promotion || castles ? 900 : 650);
      }, Math.max(0, wait));
    });
  }

  function offered(game, side, act) {
    const st = game.state(now());
    if (!st.offer || st.offer === side) return;
    if (game !== current) newGame(game);
    if (offer) return;
    const plies = game.snapshot(now()).moves.length;
    const fire = () => {
      clearTimeout(offer.timer);
      offer = null;
      const s = game.state(now());
      // moved on before the answer: the offer has lapsed
      if (!s.offer || s.offer === side || game.snapshot(now()).moves.length !== plies) return;
      const moveNumber = Number(game.snapshot(now()).fen.split(' ')[5]);
      const yes = score <= -60 || (Math.abs(score) <= 30 && moveNumber > 30) || (s.clock[side] < 10000 && score <= 100);
      act({ type: 'answer', yes });
    };
    offer = { fire, timer: setTimeout(fire, 1000 + random() * 500) };
  }

  boot();

  return {
    ready,
    turn,
    offered,
    cancel,
    dispose() {
      cancel();
      drop();
    },
  };
}

const square = (i) => FILES[i & 15] + (8 - (i >> 4));
const uciOf = (m) => m.from + m.to + (m.promotion ?? '');
const internalUci = (m) => square(m.from) + square(m.to) + (m.promotion ?? '');

const INFO = / multipv (\d+) score (cp|mate) (-?\d+)(?!\d| lowerbound| upperbound).* pv (\S+)/;

// Files an engine `info` line under its MultiPV rank; the deepest report of a rank wins.
export function readInfo(line, lines) {
  const m = INFO.exec(line);
  if (!m) return;
  const n = Number(m[3]);
  lines[m[1] - 1] = { uci: m[4], score: m[2] === 'cp' ? n : Math.sign(n) * 100000 - 100 * n };
}

const taken = (m) => (m.captured ? VALUE[m.captured] : 0) + (m.promotion ? VALUE[m.promotion] - VALUE.p : 0);
const cheapestFirst = (a, b) => (VALUE[a.piece] || 10000) - (VALUE[b.piece] || 10000);

// What the side to move wins by `capture`, once the exchange on that square is played out.
function trade(chess, capture) {
  chess._makeMove(capture);
  const [back] = chess._moves().filter((m) => m.captured && m.to === capture.to).sort(cheapestFirst);
  const value = taken(capture) - (back ? Math.max(0, trade(chess, back)) : 0);
  chess._undoMove();
  return value;
}

function mates(chess, move) {
  chess._makeMove(move);
  const mated = chess.isCheck() && !chess._moves().length;
  chess._undoMove();
  return mated;
}

// Material one move wins or loses at once, counting the best capture it allows in reply.
export function outcome(chess, move) {
  chess._makeMove(move);
  const replies = chess._moves();
  let value;
  // Infinity: mate. -Infinity: allows mate in one, or stalemates.
  if (!replies.length) value = chess.isCheck() ? Infinity : -Infinity;
  else if (replies.some((r) => mates(chess, r))) value = -Infinity;
  else {
    const tried = new Set();
    let threat = 0;
    for (const r of replies.filter((m) => m.captured).sort(cheapestFirst)) {
      if (tried.has(r.to)) continue;
      tried.add(r.to);
      threat = Math.max(threat, trade(chess, r));
    }
    value = taken(move) - threat;
  }
  chess._undoMove();
  return value;
}

// Whether `uci` puts a piece back on a square it left within the mover's last four moves.
function goesBack(uci, moves) {
  let at = uci.slice(0, 2);
  for (let k = 2; k <= 8 && k <= moves.length; k += 2) {
    const past = moves.at(-k);
    if (past.slice(2, 4) !== at) continue;
    at = past.slice(0, 2);
    if (at === uci.slice(2, 4)) return true;
  }
  return false;
}

// Attacked by something cheaper, or attacked and undefended: a piece that has to move.
function chased(chess, from, type) {
  const attackers = chess.attackers(from, chess.turn() === 'w' ? 'b' : 'w');
  return attackers.length > 0 && (!chess.attackers(from, chess.turn()).length ||
    attackers.some((s) => (VALUE[chess.get(s).type] || 10000) < VALUE[type]));
}

// Picks from the engine's lines [{uci, score}] the move a club player would play.
// `moves` are the game's moves so far, `takenOn` the square the mover has just lost a piece on.
export function chooseMove({ fen, lines, left, random, moves = [], takenOn, mean = MEAN_LOSS }) {
  const chess = new Chess(fen);
  const legal = chess._moves();
  const entries = [];
  for (const { uci, score } of lines.filter(Boolean).sort((a, b) => b.score - a.score)) {
    const move = legal.find((m) => internalUci(m) === uci);
    if (move && !entries.some((e) => e.uci === uci)) entries.push({ uci, score, move, wins: outcome(chess, move) });
  }
  if (!entries.length) return null;
  const [best] = entries;
  // a winning or lost position makes centipawns matter less, but never a free piece
  const squeeze = 1 + Math.max(0, Math.abs(best.score) - 300) / 300;
  const loss = (e) => (best.score - e.score) / squeeze;

  // Mistakes visible one move deep: material that could be had, or kept, and is not.
  const sound = Math.max(...entries.filter((e) => loss(e) <= 100).map((e) => e.wins));
  const atStake = (e) => sound - e.wins;
  const blunder = (e) => atStake(e) >= PIECE || (atStake(e) >= 90 && e !== best && best.score - e.score >= 60);
  // Aimless-looking moves: back again for no reason, or walking a king that could still castle.
  const rights = chess.getCastlingRights(chess.turn());
  const mayCastle = (rights.k || rights.q) && !chess.isCheck();
  const aimless = ({ uci, move }) =>
    (!move.captured && goesBack(uci, moves) && !chased(chess, uci.slice(0, 2), move.piece)) ||
    (mayCastle && move.piece === 'k' && Math.abs((move.to & 15) - (move.from & 15)) !== 2);

  const slip = random();
  const rate = (e) => (left < 5000 ? 0.15 : left < 15000 ? 0.08 : left > 30000 && atStake(e) >= PIECE ? 0 : 0.02);
  let pick = entries.find((e) => blunder(e) && !aimless(e) && slip < rate(e));

  if (!pick) {
    let pool = entries.filter((e) => !blunder(e) && (e === best || loss(e) <= 300));
    if (!pool.length) pool = [best];
    // measured from the best move still on offer, which need not be the engine's first
    if (slip >= 0.02 && pool.some((e) => !aimless(e) && loss(e) - loss(pool[0]) <= 60)) pool = pool.filter((e) => !aimless(e));
    const pressure = left < 5000 ? 2.5 : left < 15000 ? 1.7 : 1;
    const target = -mean * pressure * Math.log(1 - random());
    pick = pool.reduce((a, b) => (Math.abs(loss(b) - target) < Math.abs(loss(a) - target) ? b : a));
  }

  const { move, uci, score, wins } = pick;
  const obvious = legal.length === 1 || wins === Infinity ||
    (Boolean(move.captured) && (uci.slice(2, 4) === takenOn || wins >= 90 || (pick === best && best.score - (entries[1]?.score ?? -Infinity) >= 150))) ||
    // the only one of the engine's moves that does not lose material
    (wins >= -50 && entries.length > 1 && entries.every((e) => e === pick || e.wins < -50));
  const complex = Math.abs(best.score) < 150 && entries.filter((e) => best.score - e.score <= 40).length >= 4;
  return { uci, score, obvious, complex };
}

// Centipawn bonus for standing on a 0x88 square, seen from the piece's own side.
function placed(type, color, i) {
  const file = i & 15;
  const rank = color === 'w' ? 7 - (i >> 4) : i >> 4;
  const centre = 7 - Math.abs(file - 3.5) - Math.abs(rank - 3.5);
  switch (type) {
    case 'p': return (rank - 1) * 5 + (file > 1 && file < 6 ? rank * 3 : 0);
    case 'n': return centre * 10;
    case 'b': return centre * 6;
    case 'q': return centre * 2;
    case 'r': return rank === 6 ? 20 : 0;
    default: return -centre * 6 - rank * 10;
  }
}
