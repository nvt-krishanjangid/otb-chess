// Rules, clocks, phases, draws and restore. Time is always passed in.
import { Chess } from './vendor/chess.js';

const MAX_PLIES = 1200;
const other = (side) => (side === 'w' ? 'b' : 'w');
const isSide = (s) => s === 'w' || s === 'b';
const darkSquare = ({ square }) => (square.charCodeAt(0) + Number(square[1])) % 2 === 0;

// Could `color` ever mate, given the pieces [{square,type,color}] on the board?
export function canMate(pieces, color) {
  const own = pieces.filter((p) => p.color === color && p.type !== 'k');
  if (!own.length) return false;
  if (own.length === 1 && own[0].type === 'n') {
    return pieces.some((p) => p.color !== color && p.type !== 'k' && p.type !== 'q');
  }
  if (own.every((p) => p.type === 'b')) {
    const bishops = pieces.filter((p) => p.type === 'b');
    return new Set(bishops.map(darkSquare)).size > 1 || pieces.some((p) => p.type === 'p' || p.type === 'n');
  }
  return true;
}

// inc is in seconds. `fen` sets a custom start position and is not part of a snapshot.
export function createGame({ minutes, inc = 0, now, fen, restore }) {
  let chess, uci, sans, reps, captured, lastMove, legal;
  let phase, paused, ms, since, offer, offered, result, low;
  let last = now;
  const grace = { w: 0, b: 0 };

  const advance = (t) => (last = Math.max(last, t));
  const key = () => chess.fen().split(' ').slice(0, 4).join(' ');
  const count = () => reps.set(key(), (reps.get(key()) ?? 0) + 1);
  const halfMoves = () => Number(chess.fen().split(' ')[4]);
  const legalMoves = () => (legal ??= chess.moves({ verbose: true }));
  const board = () => chess.board().flat().filter(Boolean);
  const live = () => phase === 'think' || phase === 'press';
  const actor = () => (phase === 'press' ? other(chess.turn()) : chess.turn());
  const running = () => (live() && !paused ? actor() : null);
  const left = (side, t) => (running() === side ? ms[side] - (Math.max(last, t) - since) : ms[side]);
  const claimable = () => live() && (reps.get(key()) >= 3 ? 'threefold' : halfMoves() >= 100 ? 'fifty' : false);

  function newBoard() {
    chess = fen ? new Chess(fen) : new Chess();
    uci = [];
    sans = [];
    reps = new Map();
    captured = { w: [], b: [] };
    lastMove = null;
    legal = null;
    count();
  }

  function reset() {
    newBoard();
    phase = 'setup';
    paused = false;
    ms = { w: minutes * 60000, b: minutes * 60000 };
    since = last;
    offer = null;
    offered = {};
    result = null;
    low = { w: {}, b: {} };
  }

  // Plays a move already known to be legal and returns the event description of it.
  function apply(from, to, promotion) {
    const m = chess.move({ from, to, promotion });
    legal = null;
    uci.push(from + to + (m.promotion ?? ''));
    sans.push(m.san);
    count();
    const move = { from, to, piece: m.piece, san: m.san };
    if (m.captured) {
      move.captured = m.captured;
      move.victimSquare = m.isEnPassant() ? to[0] + from[1] : to;
      captured[m.color].push(m.captured);
    }
    if (m.promotion) move.promotion = m.promotion;
    if (m.isKingsideCastle()) move.rook = { from: 'h' + from[1], to: 'f' + from[1] };
    if (m.isQueensideCastle()) move.rook = { from: 'a' + from[1], to: 'd' + from[1] };
    lastMove = move;
    return move;
  }

  function finish(winner, reason) {
    const side = running();
    if (side) ms[side] = Math.max(0, left(side, last));
    phase = 'over';
    paused = false;
    offer = null;
    result = { winner, reason };
    return [{ type: 'over', result: { ...result } }];
  }

  // The side `loser` flagged, resigned or left: a draw if the other could never mate.
  const forfeit = (loser, reason) => finish(canMate(board(), other(loser)) ? other(loser) : null, reason);

  // Every timed call comes through here first, so the flag always wins over the action.
  function settle(t) {
    advance(t);
    const side = running();
    if (!side) return [];
    const remaining = left(side, last);
    if (remaining <= -grace[side]) {
      ms[side] = 0;
      since = last;
      return forfeit(side, 'flag');
    }
    for (const seconds of [10, 30]) {
      if (remaining <= seconds * 1000 && !low[side][seconds]) {
        low[side][seconds] = true;
        if (seconds === 10) low[side][30] = true;
        return [{ type: 'low', side, seconds }];
      }
    }
    return [];
  }

  function moveAction(side, { from, to, promotion }) {
    if (phase !== 'think' || side !== chess.turn()) return null;
    if (!legalMoves().some((m) => m.from === from && m.to === to && (!m.promotion || m.promotion === promotion))) return null;
    const move = apply(from, to, promotion);
    phase = 'press';
    if (offer && offer !== side) offer = null;
    const mate = chess.isCheckmate();
    const events = [{ type: 'move', side, move, check: chess.isCheck(), mate }];
    if (mate) events.push(...finish(side, 'checkmate'));
    else if (chess.isStalemate()) events.push(...finish(null, 'stalemate'));
    else if (chess.isInsufficientMaterial()) events.push(...finish(null, 'insufficient'));
    else if (reps.get(key()) >= 5) events.push(...finish(null, 'fivefold'));
    else if (halfMoves() >= 150) events.push(...finish(null, 'seventyfive'));
    return events;
  }

  // Returns the events of an accepted action, or null when it is not allowed now.
  function perform(side, action) {
    switch (action.type) {
      case 'move':
        return moveAction(side, action);
      case 'press':
        if (phase !== 'press' || side !== actor()) return null;
        ms[side] = left(side, last) + inc * 1000;
        phase = 'think';
        since = last;
        offered = {};
        return [{ type: 'press', side }];
      case 'offer':
        if (offer || offered[side]) return null;
        offer = side;
        offered[side] = true;
        return [{ type: 'offer', side }];
      case 'answer': {
        if (!offer || offer === side) return null;
        const yes = action.yes === true;
        offer = null;
        const events = [{ type: 'answer', side, yes }];
        if (yes) events.push(...finish(null, 'agreement'));
        return events;
      }
      case 'claim': {
        const reason = claimable();
        return reason && side === actor() ? finish(null, reason) : null;
      }
      case 'resign':
        return forfeit(side, 'resign');
      default:
        return null;
    }
  }

  // Replaces everything with a snapshot. Returns null if it is broken (nothing changes),
  // otherwise whether the pieces had to be moved to match it.
  function load(snap, t) {
    const okMs = (v) => Number.isFinite(v) && v >= 0;
    const okResult = (r) => r && typeof r.reason === 'string' && (r.winner === null || isSide(r.winner));
    if (snap?.v !== 1 || !(Number.isFinite(snap.minutes) && snap.minutes > 0) || !okMs(snap.inc)) return null;
    if (!Array.isArray(snap.moves) || snap.moves.length > MAX_PLIES || !okMs(snap.ms?.w) || !okMs(snap.ms?.b)) return null;
    if (!['setup', 'think', 'press', 'over'].includes(snap.phase)) return null;
    if (snap.offer !== null && !isSide(snap.offer)) return null;
    if (snap.phase === 'over' ? !okResult(snap.result) : snap.result !== null) return null;
    if ((snap.phase === 'setup' && snap.moves.length) || (snap.phase === 'press' && !snap.moves.length)) return null;

    const changed = snap.moves.length !== uci.length || uci.some((m, i) => snap.moves[i] !== m);
    const before = [chess, uci, sans, reps, captured, lastMove];
    try {
      // Replay into a fresh board, so a broken move list leaves the old one intact.
      if (changed) {
        newBoard();
        for (const m of snap.moves) apply(m.slice(0, 2), m.slice(2, 4), m[4]);
      }
    } catch {
      [chess, uci, sans, reps, captured, lastMove] = before;
      legal = null;
      return null;
    }
    minutes = snap.minutes;
    inc = snap.inc;
    ms = { w: snap.ms.w, b: snap.ms.b };
    since = advance(t);
    phase = snap.phase;
    paused = false;
    offer = snap.offer;
    offered = { w: snap.offered?.w === true, b: snap.offered?.b === true };
    result = snap.result && { winner: snap.result.winner, reason: snap.result.reason };
    for (const side of ['w', 'b']) {
      if (ms[side] <= 30000) low[side][30] = true;
      if (ms[side] <= 10000) low[side][10] = true;
    }
    return changed;
  }

  reset();
  if (restore && load(restore, now) !== null) paused = live();

  return {
    act(side, action, t) {
      const events = settle(t);
      if (!live() || paused) return { ok: false, events, error: result?.reason === 'flag' ? 'flag' : 'not running' };
      const done = isSide(side) ? perform(side, action) : null;
      if (!done) return { ok: false, events, error: `${action?.type} not allowed` };
      return { ok: true, events: [...events, ...done] };
    },
    start(t) {
      if (phase === 'setup') {
        phase = 'think';
        since = advance(t);
      }
      return [];
    },
    tick: settle,
    // `from` is when contact was lost: what ran since is given back, but nothing from before the
    // running clock was started. A flag that had not fallen by then does not fall now.
    pause(t, from = t) {
      const contact = Math.min(t, from);
      const events = settle(contact);
      const side = running();
      if (side) ms[side] -= Math.max(0, contact - since);
      advance(t);
      if (live()) paused = true;
      return events;
    },
    resume(t) {
      advance(t);
      if (paused) {
        paused = false;
        since = last;
      }
      return [];
    },
    state(t) {
      const side = actor();
      const pieces = board();
      return {
        phase: paused ? 'paused' : phase,
        side,
        board: pieces.map(({ square, type, color }) => ({ square, type, color })),
        clock: { w: Math.max(0, Math.floor(left('w', t))), b: Math.max(0, Math.floor(left('b', t))), running: running() },
        legal: phase === 'think' && !paused
          ? legalMoves().map((m) => ({
            from: m.from,
            to: m.to,
            ...(m.promotion && { promotion: m.promotion }),
            ...(m.captured && { captured: m.captured }),
          }))
          : [],
        lastMove,
        check: chess.isCheck() ? pieces.find((p) => p.type === 'k' && p.color === chess.turn()).square : null,
        history: [...sans],
        captured: { w: [...captured.w], b: [...captured.b] },
        offer,
        claimable: Boolean(claimable()),
        result: result && { ...result },
      };
    },
    snapshot(t) {
      return {
        v: 1,
        minutes,
        inc,
        moves: [...uci],
        fen: chess.fen(),
        ms: { w: Math.max(0, Math.floor(left('w', t))), b: Math.max(0, Math.floor(left('b', t))) },
        phase,
        offer,
        offered: { w: !!offered.w, b: !!offered.b },
        result: result && { ...result },
      };
    },

    // Used by protocol.js only.
    load,
    peek: () => ({ phase, paused, side: actor(), offer, result }),
    // Unclamped, so it goes negative inside the flag grace.
    left: (side, t) => left(side, t),
    setGrace(side, extra) {
      grace[side] = extra;
    },
    setClock(side, value, t) {
      advance(t);
      ms[side] = value + (running() === side ? last - since : 0);
    },
    // The host's ruling, which also replaces a guest's own unconfirmed result.
    end(t, winner, reason) {
      advance(t);
      return finish(winner, reason);
    },
    forfeit(t, loser, reason) {
      advance(t);
      return phase === 'over' || phase === 'setup' ? [] : forfeit(loser, reason);
    },
  };
}
