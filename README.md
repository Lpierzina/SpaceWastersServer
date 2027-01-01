# SpaceWasters Server

The multiplayer server for **SpaceWasters: Wreck Racing**
([game repo](https://github.com/Lpierzina/SpaceWastelandRacer)): rooms, lobbies and live races
over WebSockets.

- **Quick match** puts you in a public room with whoever is waiting; it starts when everyone is ready.
- **Private rooms** have a four-character code to share. The host picks the track and starts the race.
- Up to **8 racers** a room, on any of the 10 tracks, each flying Vex, Nyla, Grokk, K-7,
  Asteroid Bomber or Boost Junky. Every ship is stock.
- **Grand Prix**: the host can make it five races with the same racers, on tracks they pick. Finishing
  places score Formula 1 points (25-18-15-12-10-8-6-4), and the fastest lap of a race 3 more. Flashy
  flying earns credits: near misses, tricks, overtakes, blowing up, wrecking a rival, with bonuses for
  the three flashiest drivers of each race, for the podium, and for whoever is last in the standings. Between races the credits buy parts. After the fifth race everything resets.
- **Bots**: the host can fill empty seats with up to 7 AI racers (Easy, Normal or Hard). They give
  their seats to players who join. The host's game flies them; if the host leaves mid-race, the
  next host's game takes them over.
- **Voice chat**: players in a private room can talk over their headsets, if they choose to. The sound goes
  straight from game to game, encrypted; the server only introduces the players to each other and never hears it.
- Every game flies its own ship and sends its position 20 times a second; the server starts every
  race on one shared clock, relays the ships, EMPs, bombs and rams between players, and settles the results.

No dependencies, no build: plain Node.js (22 or newer) and the files in this repo.

## Run it

```bash
node server.mjs
```

It listens on `$PORT` (default 8080). In the game, open the page with
`?server=ws://localhost:8080` to use a local server, or set the server address in
Multiplayer → Server.

- `GET /health` → `{ ok, version, protocol, uptime, errors, rooms, players, racing, grandsPrix, bots, talking }`
  (`errors`: how many things went wrong since it started; it carries on)
- `GET /debug/errors` → the last 20 of them, with where they happened
- `GET /` → a line of text saying what this is
- WebSocket on any path → the game protocol, see [docs/PROTOCOL.md](docs/PROTOCOL.md)

Optional: `ALLOWED_ORIGINS=https://spacewastelandracer.shadw.app,http://localhost:5173` refuses
WebSocket connections from other web pages (connections without an Origin header, such as
tests and tools, are always allowed).

### Voice chat

Two games talk directly (WebRTC), and need a STUN server to learn their own address on the internet. The public ones of
Cloudflare and Google are used unless `ICE_SERVERS` says otherwise, as a JSON list:

```bash
ICE_SERVERS='[{"urls":"stun:stun.example.com:3478"},{"urls":"turn:turn.example.com:3478","username":"u","credential":"c"}]' node server.mjs
```

Some pairs of players can't reach each other directly, mostly on mobile networks and behind strict firewalls; the game
tells them so, and they race on without hearing each other. A TURN server relays the sound for them. None is set up: they cost money to run.
The games are told whatever is in `ICE_SERVERS`, a TURN password included, so give it one that can be changed.

## Test

```bash
node --test test/*.test.mjs
```

The tests cover the WebSocket framing (including a raw socket sending fragmented and unmasked
frames), the room and race rules on a hand-wound clock, bots (seats, relay, finishes, EMPs, the
host leaving mid-race, version-1 games), the Grand Prix (points, credits, the shop and its clock,
players leaving, the reset), voice chat (who is in it, what is passed on and what isn't), a whole two-player race through the real server, and that it stays up: started
through a linked folder or a launcher, with connections cut off at any point, and with a message that breaks a room.

## Deploy on Shadw

`fluid.json` declares one function, `game`, started with `node server.mjs`, and routes every path
to it (WebSocket upgrades are passed straight through). There is no `package.json` and no build
step, so Shadw runs the files as they are.

Shadw's edge drops the `Connection` header when it hands a WebSocket handshake to the function.
Node only treats a request as an upgrade when it has both `Upgrade: websocket` and
`Connection: Upgrade`, so `src/ws.mjs` puts the missing header back before Node reads the request.
Without that, the server answers the handshake as a plain page and every game connection fails.

If WebSockets still don't get through, the game falls back to **HTTP long-polling** (`POST /poll`,
see `docs/PROTOCOL.md`), which carries the same messages over ordinary requests.
`/debug/ws` lists the last 20 WebSocket handshakes as they reached the server: header names, plus
the `Upgrade`/`Connection` values. Use it to see what a host's proxy did to them.

- **One instance** (`min_instances` = `max_instances` = 1): every room lives in that process's
  memory, so all players must reach the same one. It stays warm so a race is never cold-started.
- **`max_concurrency` 1000**: each open WebSocket holds one request slot for as long as it is open,
  and so does each polling player's waiting receive (up to 15 s at a time).
- Rooms are in memory: a redeploy ends races in progress and the games return to the menu.

If the address answers `DEPLOYMENT_CIRCUIT_OPEN`, Shadw has given up on the server for now: it stopped, or never
answered on its port, several times in a row. Two faults here that can cause that were fixed in 1.4.1: a refused WebSocket handshake
whose sender hung up ended the whole process, and `server.mjs` quit without a word when it was started by a path spelled
another way (a linked folder, a launcher). Shadw tries again by itself, so a deployment that works recovers without help.

After deploying, check `https://<your-server-host>/health`, then point the game at
`wss://<your-server-host>` (the game's default is `wss://spacewastersserver.shadw.app`).

## Layout

| file | what |
|---|---|
| `server.mjs` | starts the server: port, origins, shutting down, the last safety net |
| `src/app.mjs` | the server itself: HTTP + WebSocket, health, heartbeat, what went wrong |
| `src/ws.mjs` | RFC 6455 WebSocket handshake and framing (text only) |
| `src/poll.mjs` | HTTP long-polling transport (`POST /poll`) |
| `src/rooms.mjs` | the lobby: players, rooms, the race flow |
| `src/grandprix.mjs` | the Grand Prix rules: points, credits, part prices, the standings |
| `src/protocol.mjs` | protocol version, tracks, racers, the bot roster, limits, name cleaning |
| `docs/PROTOCOL.md` | every message |
