// A Grand Prix: five races with the same racers. Finishing places score points, as in Formula 1, and nothing else does.
// Money is for flashy flying (near misses, overtakes, blowing up, wrecking a rival), with something extra for the podium;
// between the races it buys parts for your ship. When the last race is over it all goes: the next Grand Prix
// starts from nothing. The rules only: rooms.mjs runs the races and the clock.
//
// Money and parts are kept here, not in the games, so everyone sees the same ones. Each game works out what the parts
// do to the ships it flies (its own data/parts.ts); the prices are sent with `welcome`.

export const GP = {
  /** races in a Grand Prix */
  races: 5,
  /** points for 1st, 2nd, … : Formula 1's (a room holds 8, so the last two aren't reached) */
  points: [25, 18, 15, 12, 10, 8, 6, 4, 2, 1],
  /**
   * Flash: money for a move, as each game reports those of the ships it flies. A near miss (`chain`: from the third in a
   * row), passing a rival (once each per lap), blowing up, and wrecking a rival (theirs says who did it). A race of the AI
   * pilots makes about 3500 a racer and 5000 or more for the flashiest. It buys parts; it scores no points.
   */
  flash: { near: 100, chain: 200, pass: 200, blown: 500, wreck: 1000 },
  /** the most of each that pay in a race: blowing up costs time, but mustn't be a living; the rest only stop nonsense */
  flashMax: { near: 200, chain: 200, pass: 80, blown: 3, wreck: 20 },
  /** and on top, for the flashiest driver of the race: more than for winning it */
  flashiest: 2000,
  /** the podium's extra money: 1st, 2nd, 3rd */
  prizes: [1500, 1000, 500],
  /** a racer still out on the track when the race is called has a place (its points and prize) if they had flown this much of it (as in Formula 1) */
  classified: 0.9,
};

/** marks per part line, Mk I to Mk X */
export const PART_MARKS = 10;
/** what each line's marks cost next to an engine's (the game's Garage prices: SpaceWastelandRacer src/data/parts.ts) */
const LINES = { engine: 1, thrusters: 0.85, armor: 0.75, boost: 0.9, nanites: 1.2 };
export const PARTS = Object.keys(LINES);
/** part line → the price of each mark */
export const PRICES = Object.fromEntries(PARTS.map(c => [c, Array.from({ length: PART_MARKS }, (_, i) => {
  const k = i + 1;
  return Math.round((LINES[c] * (900 + 300 * k + 230 * k * k)) / 100) * 100;
})]));
/** how keen a bot is on each line */
const BOT_TASTE = { engine: 4, thrusters: 2, armor: 2, boost: 3, nanites: 1 };

/** the rules, as a game needs them to show them (sent with `welcome`) */
export const GP_RULES = {
  races: GP.races, points: GP.points, prizes: GP.prizes, prices: PRICES, flash: GP.flash, flashMax: GP.flashMax, flashiest: GP.flashiest,
};

/** nobody has done anything yet: a racer's moves at the start of a race */
export const noMoves = () => Object.fromEntries(Object.keys(GP.flash).map(k => [k, 0]));
/** one more move for a racer; false if it doesn't count */
export function addMove(moves, k) {
  if (!Object.hasOwn(GP.flash, k) || moves[k] >= GP.flashMax[k]) return false;
  moves[k]++;
  return true;
}
/** what a racer's moves are worth */
export const flashOf = moves => Object.entries(GP.flash).reduce((n, [k, each]) => n + each * (moves?.[k] ?? 0), 0);

/** `n` different tracks from a list, in a random order */
export function pickTracks(all, n, random = Math.random) {
  const left = [...all], out = [];
  while (out.length < n && left.length) out.push(left.splice(Math.floor(random() * left.length), 1)[0]);
  return out;
}

export class Series {
  /** `racers`: everyone on the grid, players and bots; nobody joins later */
  constructor(tracks, racers) {
    this.tracks = [...tracks];
    /** the race being flown, or the last one flown (from 1; 0 before the first) */
    this.race = 0;
    this.rows = new Map(racers.map(o => [o.id, {
      id: o.id, name: o.name, racer: o.racer, slot: o.slot, bot: !!o.bot, gone: false,
      /** money: what is left to spend; flash: all that flashy flying has earned */
      points: 0, money: 0, flash: 0, marks: Object.fromEntries(PARTS.map(c => [c, 0])),
      /** the place in each race so far (0: not classified) */
      places: [],
    }]));
  }

  get races() { return this.tracks.length; }
  get over() { return this.race >= this.races; }

  /** a racer left: they keep their points, at the foot of the table */
  retire(id) { const r = this.rows.get(id); if (r) r.gone = true; }

  /**
   * A race is over. `results`: in finishing order, each { id, place, time }; `flown`: id → how far they had got; `moves`:
   * id → their flashy moves. Scores and pays everyone on it, and writes into each result `points` and `prize` (for the
   * place) and `flash` (the money for their moves, with the award in it for the `flashiest`).
   */
  award(results, flown, moves = () => null) {
    const home = results.filter(r => r.time !== null).map(r => flown(r.id));
    const distance = Math.max(0, ...(home.length ? home : results.map(r => flown(r.id))));
    for (const r of results) { r.moves = { ...noMoves(), ...moves(r.id) }; r.flash = flashOf(r.moves); }
    // level on flash: whoever finished ahead
    const best = results.reduce((a, r) => (r.flash > (a?.flash ?? 0) ? r : a), null);
    if (best) { best.flash += GP.flashiest; best.flashiest = true; }
    for (const r of results) {
      const row = this.rows.get(r.id);
      if (!row) continue;
      const counts = r.time !== null || (distance > 0 && flown(r.id) >= distance * GP.classified);
      r.points = counts ? GP.points[r.place - 1] ?? 0 : 0;
      r.prize = counts ? GP.prizes[r.place - 1] ?? 0 : 0;
      row.points += r.points;
      row.flash += r.flash;
      row.money += r.prize + r.flash;
      row.places.push(counts ? r.place : 0);
    }
  }

  /** the standings: points, then the most wins, second places and so on (as in Formula 1), then the last race's result */
  table() {
    const count = (r, place) => r.places.filter(p => p === place).length;
    const last = r => r.places.at(-1) || Infinity;
    return [...this.rows.values()].sort((a, b) => {
      if (a.gone !== b.gone) return a.gone ? 1 : -1;
      if (a.points !== b.points) return b.points - a.points;
      for (let p = 1; p <= this.rows.size; p++) { const d = count(b, p) - count(a, p); if (d) return d; }
      return (last(a) === last(b) ? 0 : last(a) - last(b)) || a.slot - b.slot;
    });
  }

  /** buy the next mark of a part line; returns why not, or null when it is fitted */
  buy(id, part) {
    const row = this.rows.get(id);
    if (!row || !PARTS.includes(part)) return 'bad';
    const price = PRICES[part][row.marks[part]];
    if (price === undefined) return 'maxed';
    if (price > row.money) return 'money';
    row.money -= price;
    row.marks[part]++;
    return null;
  }

  /** the bots spend what they have won, each on what it fancies */
  botsShop(random = Math.random) {
    for (const row of this.rows.values()) {
      if (!row.bot || row.gone) continue;
      for (;;) {
        const can = PARTS.filter(c => PRICES[c][row.marks[c]] <= row.money);
        if (!can.length) break;
        let k = random() * can.reduce((a, c) => a + BOT_TASTE[c], 0);
        this.buy(row.id, can.find(c => (k -= BOT_TASTE[c]) < 0) ?? can[0]);
      }
    }
  }

  view() {
    return {
      race: this.race, races: this.races, tracks: this.tracks,
      table: this.table().map(r => ({
        id: r.id, name: r.name, racer: r.racer, slot: r.slot, points: r.points, money: r.money, flash: r.flash, marks: { ...r.marks }, places: [...r.places],
        ...(r.bot ? { bot: true } : {}), ...(r.gone ? { gone: true } : {}),
      })),
    };
  }
}
