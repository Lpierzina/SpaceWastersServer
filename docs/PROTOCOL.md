# SpaceWasters multiplayer protocol (version 2)

One connection per player: a WebSocket, or HTTP long-polling where WebSockets can't get through
(see [HTTP long-polling](#http-long-polling)). Every message is JSON `{ "t": "<type>", ...fields }`,
a text frame on a WebSocket.
Times called `s`, `startAt` are **server clock** milliseconds (Unix epoch); race times are seconds.

The server is a **relay**, not a referee. Each game simulates its own ship and reports it;
the server runs rooms, starts every race on one shared clock, forwards ship states and
effects, and settles results. **Bots** are flown the same way, by the host's game
(see [Bots](#bots)).

Version 2 added bots. The server still lets version-1 games in: they race with everyone and see
bots as ordinary players, but a version-1 game never hosts bots.

## Connecting

| Client sends | Server replies |
|---|---|
| `{ t:"hello", v:2, name:"Ana", racer:"nyla" }` | `{ t:"welcome", id:"p1", name, v:2, s, tracks:[…], racers:[…], roomSize:8 }` |
| `{ t:"ping", c:<client ms> }` | `{ t:"pong", c, s }` |

`hello` must come first. `v` is 1 or 2 (`welcome` echoes it); any other `v` gets
`error{code:"version"}` and the socket is closed.
Clients estimate the clock offset from `ping`/`pong`: `offset ≈ s − (c + rtt/2)`.

## HTTP long-polling

The same messages, over `POST /poll` (also `/api/poll`). The body is JSON sent as `text/plain`, so
browsers make a simple cross-origin request with no preflight. Messages travel as strings `m`,
numbered `n` from 1 in each direction.

| Request | Reply |
|---|---|
| `{}` | `{ sid, in:[] }`: opens a session (same origin rules as WebSockets) |
| `{ sid, ack, wait }` | `{ in:[{ n, m }, …] }`: every message after `ack`, held up to `wait` ms (max 15 000) until there is one |
| `{ sid, out:[{ n, m }, …] }` | `{}`: client messages; any `n` already handled is skipped, so a send can be retried |
| `{ sid, bye:true }` | `{}`: leave |

- The server keeps each message until a later `ack` covers it, so a lost reply is recovered by
  polling again with the same `ack`.
- One receive at a time: a new one answers the previous one at once.
- Any reply can include `closed:{ code, reason }`: the session is over (an unknown `sid` gets
  code 4404). A session that hasn't polled for 15 s is closed.
- `ping`/`pong` work as on a WebSocket. Updates arrive in batches about one round trip apart, so
  the game draws other ships further behind the live clock when polling.

## Rooms

| Client sends | What happens |
|---|---|
| `{ t:"quick" }` | Joins the fullest public room in its lobby, or opens a new public room. |
| `{ t:"create", public?:bool }` | Opens a room (private unless `public:true`); you are host. |
| `{ t:"join", code:"K7QX" }` | Joins a room by its four-character code (lobby only). |
| `{ t:"leave" }` | Leaves; replies `{ t:"room", room:null }`. |
| `{ t:"set", name?, racer?, ready? }` | Changes your name, racer (`vex` `nyla` `grokk` `k7`) or ready flag (lobby only for racer and ready). |
| `{ t:"config", track?, bots?, botLevel? }` | Host only: the track (`track01` … `track10`), how many bots (0–7) and their skill (`easy` `normal` `hard`). Any of the three. |
| `{ t:"start" }` | Host only: starts the race once everyone else is ready. |

After any change everyone in the room gets the room as it now is:

```json
{ "t": "room", "room": { "code": "K7QX", "public": false, "host": "p1", "phase": "lobby",
  "track": "track05", "race": 0, "bots": 1, "botLevel": "normal",
  "players": [ { "id": "p1", "name": "Ana", "racer": "nyla", "slot": 0, "ready": false },
               { "id": "b1", "name": "Anvil", "racer": "grokk", "slot": 1, "ready": true, "bot": true } ] } }
```

`slot` (0–7) is stable while you stay in the room; games use it for your ship colour.
When a player goes, the others get `{ t:"left", id }`. If the host goes, the next host is the lowest
slot among version-2 games (then among the rest).
A **public** room starts on its own once two or more players are all ready.

## Bots

The host asks for bots with `config` (`bots`: how many, `botLevel`: how well they fly). Bots fill
the room's empty seats:

- In `room.players` a bot has `bot:true`, an id starting `b`, and is always `ready`. `room.bots` and
  `room.botLevel` are what the host asked for.
- Names and ships come from a roster of the game's wasters (Rivet, Lancer, Anvil, Lyre, …), in
  whichever ship the room has fewest of.
- A player joining a room whose seats are full of bots takes a bot's seat. When a player leaves, a
  bot comes back.
- Bots never count as players for starting: they are always ready, and a public room still needs
  two players to start by itself. A host on their own can start a race against bots.
- A version-1 host gets no bots.

**The host's game flies the bots.** It reports them with its own ship, sends their finishes and
their EMPs, and applies EMPs that hit them:

| Host sends | What happens |
|---|---|
| `{ t:"state", race, k, d, bots:[ { id, d }, … ] }` | Each bot's `d` is relayed like a player's (same fields). Other games' `bots` are ignored. |
| `{ t:"finish", race, time, as:"b1" }` | Bot `b1` crossed the line. |
| `{ t:"fx", kind, to:[ids…], as:"b1" }` | An effect from bot `b1`: the named players get `from:"b1"`. |

A player's `fx` naming a bot is passed to the host with `to` set to that bot:
`{ t:"fx", kind, from, a, b, to:"b1" }`. The host doesn't get its own bots' states back in `states`.

If the host leaves mid-race, the next host's game takes the bots over from where they were (they
are already in its race as other players' ships). If no version-2 game is left, the bots retire:
everyone gets `{ t:"left", id }` for each.

## A race

1. Server → all: `{ t:"start", race:<n>, track, startAt, s, grid:[ids…], room }`.
   `grid` is the starting order (front first), bots included. GO is at `startAt` on the server clock
   (5 seconds after `s`); games run their own countdown to it.
2. Client → server, about 15–20 times a second:
   `{ t:"state", race:<n>, k:<seq>, d:{ p, x, y, yw, pt, v, l, h, f } }`

   | field | meaning |
   |---|---|
   | `p` | progress: distance flown along the track since the start line (laps included) |
   | `x`, `y` | position in the track's cross-section |
   | `yw`, `pt` | nose yaw and pitch relative to the track (radians) |
   | `v` | speed |
   | `l` | laps completed |
   | `h` | hull, 0–1 |
   | `f` | flags: 1 boosting, 2 wrecked (respawning), 4 phasing, 8 ramming, 16 jammed, 32 finished, 64 towing |

   Server → all, 20 times a second, the states that changed since the last tick:
   `{ t:"states", s, race, p:[ { id, k, p, x, y, yw, pt, v, l, h, f }, … ] }`
   Only those fields, only numbers, are relayed. States for another `race` are dropped.
3. Effects one player's ship has on another's:
   `{ t:"fx", kind:"emp"|"ram", to:[ids…], a?, b? }` → each named player gets
   `{ t:"fx", kind, from, a, b }` and applies it to its own ship. The game sends `emp` (K-7's pulse
   jams the ships it reached). Bumps and Grokk's ram need no message: each game sees the other
   ships next to its own and shoves only its own ship. `ram` (with `a`/`b` a direction) is relayed
   for games that want to send it.
4. Crossing the line: `{ t:"finish", race, time:<seconds> }` → all get
   `{ t:"finished", id, time, place }` (`place` = order of arrival so far, bots included).
   The server keeps `time` within a couple of seconds of its own clock.
5. The race is called when everyone still connected has finished (bots still flying then get
   10 s more), 45 s after the first **player** finishes (a bot finishing first starts no clock),
   or after 15 minutes. All get
   `{ t:"results", race, track, results:[ { id, name, racer, place, time|null, bot? } ] }`
   (unfinished racers ranked by progress, `time:null`; bots marked `bot:true`) and then a `room`
   in phase `lobby` with everyone's ready flag cleared.

Joining is only possible in the lobby. A player who drops mid-race is removed and no longer
holds the race up.

## Errors

`{ t:"error", code, msg }` — `msg` is shown to players as is.

| code | when |
|---|---|
| `hello` | anything but `hello`/`ping` before `hello` |
| `version` | protocol version outside 1–2 (the socket closes) |
| `bad` | not JSON, no type, unknown type, track, bot count or bot skill |
| `noroom` | unknown code, or not in a room |
| `roomfull`, `racing` | can't join that room now |
| `host`, `notready` | only the host may do that, or a player isn't ready |
| `busy`, `full` | the server is out of rooms or connections |
| `rate` | more than 60 messages a second (keep it up and the socket closes) |

## Limits

8 racers a room (players and bots), 500 rooms, 2000 connections, 16 KB a message, 60 messages a second,
names of up to 16 letters, digits, spaces and `. _ -`. Text frames only. The server pings every
20 seconds and drops a connection that has been silent for 60.
