// The wire protocol shared with the game (SpaceWastelandRacer src/net/protocol.ts mirrors these values).
// Every message is one JSON text frame: { "t": "<type>", ...fields }. See docs/PROTOCOL.md.

/** bumped when a message changes shape; a client outside MIN_PROTOCOL_VERSION..PROTOCOL_VERSION is turned away with error "version" */
export const PROTOCOL_VERSION = 2;
/** the oldest game still let in: a version-1 game races with everyone (bots look like players to it) but can't fly bots as host */
export const MIN_PROTOCOL_VERSION = 1;

export const TRACKS = ['track01', 'track02', 'track03', 'track04', 'track05', 'track06', 'track07', 'track08', 'track09', 'track10'];
export const RACERS = ['vex', 'nyla', 'grokk', 'k7', 'bomber', 'junky'];
/** racers only a game that says `gp` in its hello can fly as bots (1.39.0): they are newer than protocol 2 */
export const NEW_RACERS = ['bomber', 'junky'];

/** bot skill, as the game's own difficulty setting */
export const BOT_LEVELS = ['easy', 'normal', 'hard'];
/** bot pilots: wasters from the game's world, each in the ship their people fly */
export const BOT_ROSTER = [
  { name: 'Moth', racer: 'vex' }, { name: 'Rivet', racer: 'vex' }, { name: 'Jackal', racer: 'vex' }, { name: 'Sparks', racer: 'vex' }, { name: 'Soot', racer: 'vex' },
  { name: 'Lancer', racer: 'nyla' }, { name: 'Picket', racer: 'nyla' }, { name: 'Rapier', racer: 'nyla' }, { name: 'Vesper', racer: 'nyla' }, { name: 'Gilt', racer: 'nyla' },
  { name: 'Anvil', racer: 'grokk' }, { name: 'Ironjaw', racer: 'grokk' }, { name: 'Slag', racer: 'grokk' }, { name: 'Kettle', racer: 'grokk' }, { name: 'Girder', racer: 'grokk' },
  { name: 'Nine', racer: 'k7' }, { name: 'Twelve', racer: 'k7' }, { name: 'Lyre', racer: 'k7' }, { name: 'Cantor', racer: 'k7' }, { name: 'Hush', racer: 'k7' },
  { name: 'Fuse', racer: 'bomber' }, { name: 'Boomer', racer: 'bomber' }, { name: 'Grit', racer: 'bomber' }, { name: 'Squib', racer: 'bomber' }, { name: 'Blasting Cap', racer: 'bomber' },
  { name: 'Jitters', racer: 'junky' }, { name: 'Nitro', racer: 'junky' }, { name: 'Skitter', racer: 'junky' }, { name: 'Zip', racer: 'junky' }, { name: 'Twitch', racer: 'junky' },
];

export const LIMITS = {
  /** players in one room */
  roomSize: 8,
  /** rooms on one server */
  rooms: 500,
  /** connections on one server */
  connections: 2000,
  /** largest message a client may send, in bytes */
  messageBytes: 16 * 1024,
  /** messages a client may send per second (ship states at 20/s leave plenty of room) */
  messagesPerSecond: 60,
  /** player names: letters, digits, space, . _ - */
  nameLength: 16,
  /** seconds from the start command to GO */
  countdownMs: 5000,
  /** after the first player (not bot) finishes, the others have this long before the race is called */
  finishWindowMs: 45000,
  /** once every player has finished, bots still flying get this long to cross the line */
  botGraceMs: 10000,
  /** between the races of a Grand Prix: this long to look at the standings and buy parts (or until everyone is ready) */
  shopMs: 75000,
  /** a race is called after this long whatever happens (a stuck client cannot hold a room forever) */
  raceMaxMs: 15 * 60 * 1000,
  /** no lap of any track is this short, in seconds (a Grand Prix's fastest lap scores) */
  minLap: 10,
  /** ship-state relay rate */
  tickHz: 20,
  /** a connection that has said nothing (not even a pong) for this long is dropped */
  idleMs: 60000,
};

/**
 * Voice chat: the sound goes straight from player to player (WebRTC), never through this server, which only passes on
 * what two games need to find each other. These public servers tell a game its own address on the internet; where that
 * isn't enough (some phone networks, strict firewalls) a relay is needed, see ICE_SERVERS in the README.
 */
export const DEFAULT_ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

/** the ICE_SERVERS setting: a JSON list of { urls, username?, credential? }; anything else is a mistake worth saying */
export function iceServers(text) {
  if (!text) return DEFAULT_ICE;
  const list = JSON.parse(text), strings = v => (typeof v === 'string' ? [v] : v);
  const ok = s => s && typeof s === 'object' && Array.isArray(strings(s.urls)) && strings(s.urls).length > 0
    && strings(s.urls).every(u => typeof u === 'string' && /^(stun|turns?):/.test(u));
  if (!Array.isArray(list) || !list.every(ok)) throw new Error('ICE_SERVERS must be a JSON list like [{"urls":"stun:example.com:3478"}]');
  return list.map(s => ({ urls: strings(s.urls), ...(s.username ? { username: String(s.username), credential: String(s.credential ?? '') } : {}) }));
}

/** room codes: four letters with nothing easily misread (no I, L, O, 0, 1) */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** a player's name, cleaned: allowed characters only, trimmed, at most LIMITS.nameLength; empty becomes "Waster" */
export function cleanName(v) {
  const s = String(v ?? '').replace(/[^A-Za-z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.nameLength).trim();
  return s || 'Waster';
}

export const cleanCode = v => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);

/** a finite number, or the fallback */
export const num = (v, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
