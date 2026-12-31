// Looking back through a game: the table as it stood, rebuilt from the game's own move list.
import { Chess } from './vendor/chess.js';

/** After `ply` half-moves of `sans`, a game from the usual start. */
export function positionAt(sans, ply) {
  const chess = new Chess();
  const captured = { w: [], b: [] };
  let lastMove = null;
  for (const san of sans.slice(0, Math.max(0, ply))) {
    const m = chess.move(san);
    if (m.captured) captured[m.color].push(m.captured);
    lastMove = { from: m.from, to: m.to, san: m.san };
  }
  const board = chess.board().flat().filter(Boolean).map(({ square, type, color }) => ({ square, type, color }));
  const check = chess.isCheck() ? board.find((p) => p.type === 'k' && p.color === chess.turn()).square : null;
  return { board, captured, lastMove, check };
}
