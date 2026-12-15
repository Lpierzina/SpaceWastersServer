// The wire protocol shared with the game (SpaceWastelandRacer src/net/protocol.ts mirrors these values).
// Every message is one JSON text frame: { "t": "<type>", ...fields }. See docs/PROTOCOL.md.

/** bumped when a message changes shape; a client on another version is turned away with error "version" */
export const PROTOCOL_VERSION = 1;

export const TRACKS = ['track01', 'track02', 'track03', 'track04', 'track05', 'track06', 'track07', 'track08', 'track09', 'track10'];
export const RACERS = ['vex', 'nyla', 'grokk', 'k7'];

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
  /** after the first finisher, the others have this long before the race is called */
  finishWindowMs: 45000,
  /** a race is called after this long whatever happens (a stuck client cannot hold a room forever) */
  raceMaxMs: 15 * 60 * 1000,
  /** ship-state relay rate */
  tickHz: 20,
  /** a connection that has said nothing (not even a pong) for this long is dropped */
  idleMs: 60000,
};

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
