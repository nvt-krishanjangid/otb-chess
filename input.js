// The piece controls, as on chess.com, with no DOM: pointer input and the game state go in,
// effects come out. There are no premoves (there are none over the board): while it is not
// your turn nothing is selected, queued or stored.
//
// input: {x, y, button, buttons, hit} where hit is view.pick()'s answer; on the chosen piece it may carry
//        behind: {square, at, from}, the legal square it covers and the screen centres of both squares
// ctx:   {st, side, pressDue}; side is the colour that may move now, or null
// effects: select{square|null} move{from,to,promotion,dragged} drop look{dx,dy} releaseLook press marks

const DRAG_PX = 6;
const MARKS = { type: 'marks' };
const squareOf = (input) => (input.hit?.kind === 'square' ? input.hit.square : null);

// Squares that can be chosen to move the piece on `from`, each with the move it makes.
export function destinations(st, from) {
  const map = new Map();
  const king = st.board.find((p) => p.square === from)?.type === 'k';
  for (const m of st.legal) {
    if (m.from !== from) continue;
    const move = { to: m.to, capture: !!m.captured, promotion: !!m.promotion };
    map.set(m.to, move);
    // castling: the king may also be put on its own rook
    const files = m.to.charCodeAt(0) - from.charCodeAt(0);
    if (king && Math.abs(files) === 2) map.set((files > 0 ? 'h' : 'a') + from[1], move);
  }
  return map;
}

export function createControls() {
  let press = null; // the pointer that is down: a piece, a look around, or a right-button mark
  let taken = null; // where the pointer chose the selected piece; null when the keyboard did
  const highlights = new Set();
  const arrows = new Map();

  const move = (from, target, dragged) => ({ type: 'move', from, to: target.to, promotion: target.promotion, dragged });
  const deselect = () => {
    controls.selected = null;
    return [{ type: 'select', square: null }, MARKS];
  };
  // ends the held piece's gesture, putting it back on its square
  function release() {
    const effects = press?.moving ? [{ type: 'drop' }] : [];
    press = controls.dragging = controls.over = null;
    return effects;
  }

  const controls = {
    selected: null,
    dragging: null, // the square of the piece following the pointer
    over: null, // the square under it

    down(input, ctx) {
      const square = squareOf(input);
      if (input.button === 2) {
        if (press?.kind === 'piece') return [...release(), MARKS];
        press = square ? { kind: 'mark', from: square } : null;
        return [];
      }
      if (input.button !== 0) return [];
      press = null;
      if (input.hit?.kind === 'clock' && ctx.pressDue) return [{ type: 'press' }];

      const effects = [];
      if (square && (highlights.size || arrows.size)) {
        highlights.clear();
        arrows.clear();
        effects.push(MARKS);
      }
      const { selected } = controls;
      const target = ctx.side && selected && square ? destinations(ctx.st, selected).get(square) : null;
      if (target) {
        controls.selected = null;
        return [...effects, move(selected, target, false), MARKS];
      }
      if (ctx.side && square && ctx.st.board.some((p) => p.square === square && p.color === ctx.side)) {
        press = { kind: 'piece', square, x: input.x, y: input.y, again: selected === square, behind: input.hit.behind, moving: false };
        if (selected === square) return effects;
        controls.selected = square;
        taken = input.x || input.y ? { x: input.x, y: input.y } : null;
        return [...effects, { type: 'select', square }, MARKS];
      }
      // an empty or illegal square deselects; a press off the board keeps the selection
      if (ctx.side && square && selected) effects.push(...deselect());
      // a drag looks around from off the board, or from anywhere while it is not your turn
      if (!square || !ctx.side) press = { kind: 'look', x: input.x, y: input.y, lastX: input.x, lastY: input.y, moving: false };
      return effects;
    },

    move(input, ctx) {
      if (!press || press.kind === 'mark') return [];
      if (press.kind === 'piece' && input.buttons & 2) return [...release(), MARKS]; // right click cancels
      if (!press.moving && Math.hypot(input.x - press.x, input.y - press.y) <= DRAG_PX) return [];
      press.moving = true;
      if (press.kind === 'look') {
        const effect = { type: 'look', dx: input.x - press.lastX, dy: input.y - press.lastY };
        press.lastX = input.x;
        press.lastY = input.y;
        return [effect];
      }
      if (!ctx.side) return [...release(), ...deselect()];
      controls.dragging = press.square;
      const over = squareOf(input);
      if (over === controls.over) return [];
      controls.over = over;
      return [MARKS];
    },

    up(input, ctx) {
      const held = press;
      if (!held || (input.button === 2) !== (held.kind === 'mark')) return [];
      press = null;
      const square = squareOf(input);
      if (held.kind === 'mark') {
        if (!square) return [];
        if (square === held.from) {
          if (!highlights.delete(square)) highlights.add(square);
        } else if (!arrows.delete(held.from + square)) arrows.set(held.from + square, { from: held.from, to: square });
        return [MARKS];
      }
      if (held.kind === 'look') return held.moving ? [{ type: 'releaseLook' }] : [];
      if (!held.moving) {
        if (!held.again) return [];
        // A second click on the chosen piece puts it back. Where it covers a legal square, the click means
        // that square if it is nearer the square's centre than the spot the piece was chosen by. (Its own
        // square's centre will not do for that spot: from the seat a man stands mostly over the square ahead.)
        const behind = held.behind;
        const ahead = behind && ctx.side ? destinations(ctx.st, held.square).get(behind.square) : null;
        if (ahead) {
          const from = taken ?? behind.from;
          const moved = Math.hypot(input.x - from.x, input.y - from.y);
          if (moved > DRAG_PX && Math.hypot(input.x - behind.at.x, input.y - behind.at.y) < moved) {
            controls.selected = null;
            return [move(held.square, ahead, false), MARKS];
          }
        }
        return deselect();
      }
      controls.dragging = controls.over = null;
      const target = ctx.side && square ? destinations(ctx.st, held.square).get(square) : null;
      if (!target) return [{ type: 'drop' }, MARKS]; // illegal: back it goes, still selected
      controls.selected = null;
      return [move(held.square, target, true), MARKS];
    },

    // the browser took the pointer away
    cancel() {
      if (press?.kind === 'look') {
        const { moving } = press;
        press = null;
        return moving ? [{ type: 'releaseLook' }] : [];
      }
      if (press?.kind !== 'piece') {
        press = null;
        return [];
      }
      return [...release(), ...deselect()];
    },

    // the turn or the game moved on: let go of everything; `all` also wipes highlights and arrows
    reset(all) {
      const effects = press?.kind === 'piece' ? release() : [];
      if (all) {
        highlights.clear();
        arrows.clear();
        press = null;
      }
      return controls.selected ? [...effects, ...deselect()] : [...effects, MARKS];
    },

    marks(st) {
      const list = controls.selected ? [...destinations(st, controls.selected).values()] : [];
      return {
        selected: controls.selected,
        targets: [...new Map(list.map((m) => [m.to, { square: m.to, capture: m.capture }])).values()],
        over: controls.over,
        highlights: [...highlights],
        arrows: [...arrows.values()],
      };
    },
  };
  return controls;
}
