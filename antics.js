// Rules for the playful slap and punch. Pure: no DOM and no way to touch the game.
// ctx = {live, held, pressing, on, peerOn, photo, clockMs, running, mode, side} describes the
// would-be striker. `mode` is 'bot', 'two', 'host' or 'guest', `running` the side whose clock runs,
// and `side` the bot's side.
const SIDE_MS = 4000;
const ANY_MS = 1200;
const ANSWER_CHANCE = 0.35;
const GRUDGE_MS = 30000; // a hit the bot could not answer in this time is forgotten
const BOT_CLOCK_MS = 30000;
const UNPROMPTED_MS = 180000;

export function createAntics({ now, random }) {
  const last = {}; // side -> time of its last strike
  let any = -Infinity;
  let hit = null; // the strike the bot has not made up its mind about
  let unprompted = now() + 60000 + random() * 120000;

  const cooling = (side, t) => t - any < ANY_MS || t - (last[side] ?? -Infinity) < SIDE_MS;

  // Everything but the cooldowns.
  function refusal(side, ctx) {
    if (ctx.photo !== false) return 'photo'; // first, and no setting reaches it
    if (!ctx.on) return 'off';
    if (ctx.mode !== 'bot' && ctx.mode !== 'two' && !ctx.peerOn) return 'peer-off';
    if (!ctx.live) return 'not-live';
    if (ctx.held) return 'holding';
    if (ctx.pressing) return 'pressing';
    if (ctx.mode === 'bot' && side === ctx.side) {
      if (ctx.running !== side) return 'not-its-clock';
      if (!(ctx.clockMs > BOT_CLOCK_MS)) return 'low-time';
    }
    return null;
  }

  function may(side, ctx) {
    const reason = refusal(side, ctx) ?? (cooling(side, now()) ? 'cooldown' : null);
    return reason ? { ok: false, reason } : { ok: true };
  }

  return {
    may,
    // Records the strike if it is allowed; showing it is the caller's job.
    strike(side, kind, ctx) {
      if (kind !== 'slap' && kind !== 'punch') return { ok: false, reason: 'kind' };
      const verdict = may(side, ctx);
      if (verdict.ok) {
        any = last[side] = now();
        if (side !== ctx.side) hit = { kind, at: any };
      }
      return verdict;
    },
    // Ask at any rate. An idea is {kind, delay}; after the delay it still has to pass strike().
    botIdea(ctx) {
      if (ctx.mode !== 'bot' || refusal(ctx.side, ctx)) return null;
      const t = now();
      const delay = 1500 + random() * 1500;
      if (cooling(ctx.side, t + delay)) return null;
      if (hit && t - hit.at <= GRUDGE_MS) {
        const { kind } = hit;
        hit = null;
        return random() < ANSWER_CHANCE ? { kind, delay } : null;
      }
      if (t < unprompted) return null;
      unprompted = t + UNPROMPTED_MS * (1 + random());
      return { kind: 'slap', delay };
    },
  };
}
