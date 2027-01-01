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

Server 1.3.0 added two racers (`bomber`, `junky`) and the [Grand Prix](#grand-prix) without a new
version: a game that knows them says `gp:true` in `hello`, and the server answers with the rules.
Server 1.4.0 added to those rules: tricks, a second and a third flashiest driver, points for the
fastest lap, and a bonus for the last in the standings. An older game plays on without knowing about
them: it sends no tricks and no laps, and is still paid what it earns otherwise.
Server 1.5.0 added [voice chat](#voice-chat), also without a new version: `welcome` has `voice`, and a game that doesn't
know it is never sent any.
Games that don't say `gp` still race with everyone; they can't be in a Grand Prix room, and as hosts
they get no bots in the two new ships.

## Connecting

| Client sends | Server replies |
|---|---|
| `{ t:"hello", v:2, name:"Ana", racer:"nyla", gp?:true }` | `{ t:"welcome", id:"p1", name, v:2, s, tracks:[…], racers:[…], roomSize:8, gp:{…}, voice:{…} }` |
| `{ t:"ping", c:<client ms> }` | `{ t:"pong", c, s }` |

`hello` must come first. `v` is 1 or 2 (`welcome` echoes it); any other `v` gets
`error{code:"version"}` and the socket is closed.
`gp` in `hello`: this game knows the Grand Prix and all six racers. `gp` in `welcome`: the
[rules](#grand-prix). `voice`: what [voice chat](#voice-chat) needs. `racers`: the ships this server lets you fly.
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
| `{ t:"set", name?, racer?, ready? }` | Changes your name, racer (`vex` `nyla` `grokk` `k7` `bomber` `junky`) or ready flag (racer in the lobby only; ready in the lobby and between the races of a Grand Prix). |
| `{ t:"config", track?, bots?, botLevel?, format?, gpTracks? }` | Host only: the track (`track01` … `track10`), how many bots (0–7), their skill (`easy` `normal` `hard`), one race or a Grand Prix (`race` `gp`) and its tracks (five ids; the same one may come up twice). Any of them. |
| `{ t:"start" }` | Host only: starts the race once everyone else is ready. |

After any change everyone in the room gets the room as it now is:

```json
{ "t": "room", "room": { "code": "K7QX", "public": false, "host": "p1", "phase": "lobby",
  "track": "track05", "race": 0, "bots": 1, "botLevel": "normal", "format": "race",
  "players": [ { "id": "p1", "name": "Ana", "racer": "nyla", "slot": 0, "ready": false },
               { "id": "b1", "name": "Anvil", "racer": "grokk", "slot": 1, "ready": true, "bot": true } ] } }
```

`phase` is `lobby`, `countdown`, `racing` or `shop` (between the races of a Grand Prix). In a Grand Prix
room `format` is `gp` and there is a `gp`, see below.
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
   | `f` | flags: 1 boosting, 2 wrecked (respawning), 4 phasing, 8 ramming, 16 jammed, 32 finished, 64 towing, 128 a speed ability running (Asteroid Bomber, Boost Junky) |

   Server → all, 20 times a second, the states that changed since the last tick:
   `{ t:"states", s, race, p:[ { id, k, p, x, y, yw, pt, v, l, h, f }, … ] }`
   Only those fields, only numbers, are relayed. States for another `race` are dropped.
3. Effects one player's ship has on another's:
   `{ t:"fx", kind:"emp"|"ram"|"bomb"|"bombhit", to:[ids…], a?, b?, c? }` → each named player gets
   `{ t:"fx", kind, from, a, b, c? }` and applies it to its own ship. The game sends `emp` (K-7's pulse
   jams the ships it reached). Bumps and Grokk's ram need no message: each game sees the other
   ships next to its own and shoves only its own ship. `ram` (with `a`/`b` a direction) is relayed
   for games that want to send it. `bomb`: the sender dropped a bomb at progress `a`, position `b`, `c`;
   it hangs in every game, and each decides whether it caught the ships it flies. `bombhit` goes back
   to the bomb's owner when it did.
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

## Grand Prix

Five races with the same racers, players and bots. Nobody can join once it has started. The server
keeps the points, the credits and the parts; `src/grandprix.mjs` has the numbers, and `welcome.gp`
sends them:

`{ races:5, points:[25,18,…], lapPoints:3, prizes:[1500,1000,500], underdog:1000,
prices:{ engine:[…10], thrusters, armor, boost, nanites },
flash:{ near:100, chain:200, trick:50, pass:200, blown:500, wreck:1000 }, flashMax:{…}, stars:[3500,1500,500], flashiest:3500 }`

(`flashiest` is the first of `stars`, for games from before 1.4.0.)

In a Grand Prix room, `room.gp` (also in `start.room`) is

```json
{ "race": 2, "races": 5, "tracks": ["track03", "…"], "shopEndsAt": 1767000000000,
  "table": [ { "id": "p1", "name": "Ana", "racer": "bomber", "slot": 0, "points": 43, "money": 1900, "flash": 7400,
               "marks": { "engine": 2, "thrusters": 0, "armor": 1, "boost": 0, "nanites": 0 }, "places": [1, 2] } ] }
```

`race` is the one being flown or the last one flown (0 in the lobby, when `table` is empty). `table`
is the standings, best first: level on points, the most wins goes ahead, then the most second places
and so on, then the last race's result. `money` is what is left to spend, `flash` all that flashy flying has
earned, `places` the place in each race (0: not classified). `bot` and `gone` (left the room: at the
foot of the table, points kept) are there when true. `room.track` is the track of the next race.

**Points** are for finishing places, and `lapPoints` for the fastest lap of the race, wherever its driver
finished (level: whoever finished ahead). A racer still flying when the race is called has a place if they
had flown 90% of the finishers' distance; otherwise no points for the place and no podium money.

Each game times the laps of the ships it flies, and says so as each one ends (the last before `finish`):

`{ t:"lap", race, time:<seconds>, as?, part? }`

`as` is a bot, from the host. `part:true`: a bot taken over in the middle of the lap, which doesn't count.
A lap can't be more than 2 seconds quicker than the time since the racer's last one on the server's clock, nor
shorter than 10 seconds.

**Credits** are for flash, as each game reports it for the ships it flies, while racing:

`{ t:"flash", race, k, by?, as? }`

| `k` | a move | how many pay in a race |
|---|---|---|
| `near` | a near miss | 200 |
| `chain` | the third or later near miss in a row | 200 |
| `trick` | a trick: the spin on Reserves during a near miss's burst of speed | 200 |
| `pass` | passed a rival (once for each rival and lap) | 80 |
| `blown` | blew up; `by`: the id of whoever caused it | 3 |

Whoever `by` names is paid for a `wreck` (20 a race) and, if a player, gets
`{ t:"flash", race, k:"wreck", who }`. A game can't claim a wreck itself. `as` is a bot, from the host. The three
racers with the most flash in a race get `stars` on top (level: whoever finished ahead), and the first three home get
`prizes`. Whoever has the fewest points in the standings after the race, of those still in the room, gets `underdog`.

After each race `results` has a `gp` (like `room.gp`, plus `final`: that was the last race), and each
result has `points` (with the fastest lap's), `prize`, `flash` (with the flashiest drivers' bonuses) and `moves` (how
many of each). Those they apply to also have `star` (1, 2 or 3 of the flashiest; the first has `flashiest:true` too,
for older games), `lap` (their quickest, in seconds), `fastest:true` and `underdog` (the credits).

Then the room is in phase `shop`. `{ t:"buy", part }` buys the next mark of `engine`, `thrusters`,
`armor`, `boost` or `nanites`, and everyone gets the room. Games fit `marks` to every ship in the
next race. Bots spend their credits by themselves. The next race starts when every player is
`ready`, or at `shopEndsAt` (75 seconds; no clock for a player on their own). After the last race the
room is back in the lobby, still set to a Grand Prix, and points, credits and parts are gone.

## Voice chat

Players in a **private** room can talk to each other. Nobody is in the chat until they join it, and leaving the room
leaves it. The sound never passes through the server: each pair of games in the chat opens a WebRTC connection of its own,
and the server passes on what the two need to do that.

`welcome.voice.ice` is the list for `RTCPeerConnection`'s `iceServers`.

| Client sends | What happens |
|---|---|
| `{ t:"voice", on:true, mic?:bool }` | Joins the room's voice chat. `mic:false`: listening only, or muted. |
| `{ t:"voice", mic:bool }` | The microphone goes on or off. |
| `{ t:"voice", on:false }` | Leaves it. |
| `{ t:"voice", to:"p2", n:<their number>, d:{…} }` | Passes `d` on to one player, who gets `{ t:"voice", from:"p1", n:<your number>, d:{…} }`. |

In `room.players`, whoever is in the chat has `voice`, a number that is new each time they join, and `mic`. A message goes
through only if both are in the chat and `n` is the number the other has now; otherwise it is dropped without an error,
because that is what happens when someone leaves while you were connecting.

Of each pair, the game whose `id` comes first (as text) makes the offer. `d` is theirs to agree on; the game uses:

- `c`: which attempt this belongs to. A new one replaces the connection before it.
- `sdp`: `{ type, sdp }`, the offer or the answer. `ice`: a list of candidates, collected for a moment so they don't
  use up the message budget.
- `again:true`: asks the one who makes the offers to start over.

## Errors

`{ t:"error", code, msg }` — `msg` is shown to players as is.

| code | when |
|---|---|
| `hello` | anything but `hello`/`ping` before `hello` |
| `version` | protocol version outside 1–2 (the socket closes) |
| `bad` | not JSON, no type, unknown type, track, bot count, bot skill, format, part, or not five tracks |
| `noroom` | unknown code, or not in a room |
| `roomfull`, `racing` | can't join that room now |
| `oldgame` | a Grand Prix with a game that doesn't know it |
| `noshop`, `maxed`, `money` | a part can't be bought: not between races, already at its last mark, too dear |
| `voice` | voice chat in a public room |
| `host`, `notready` | only the host may do that, or a player isn't ready |
| `busy`, `full` | the server is out of rooms or connections |
| `rate` | more than 60 messages a second (keep it up and the socket closes) |

## Limits

8 racers a room (players and bots), 500 rooms, 2000 connections, 16 KB a message, 60 messages a second,
names of up to 16 letters, digits, spaces and `. _ -`. Text frames only. The server pings every
20 seconds and drops a connection that has been silent for 60.
