// Starts the SpaceWasters multiplayer server (src/app.mjs). No dependencies: run it with `node server.mjs`.
// Listens on $PORT (Shadw sets it), default 8080. This file always starts it, however a host comes to run it: until 1.4.1 it
// first checked that it was the file named on the command line, and when a host spelled that path another way (a linked
// folder, a launcher of its own) it quit at once without a word.
import { createGameServer, SERVER_VERSION } from './src/app.mjs';
import { iceServers } from './src/protocol.mjs';

const port = Number(process.env.PORT) || 8080;
const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
// voice chat's ICE_SERVERS, if it's set: a mistake in it is said, and costs nobody the races
let ice, iceWrong = null;
try { ice = iceServers(process.env.ICE_SERVERS); } catch (e) { iceWrong = e; }
const { server, close, failed } = createGameServer({ origins, ice });
if (iceWrong) failed('the ICE_SERVERS setting', iceWrong);

// Every room lives in this process, so it outlives a mistake: note it and carry on. Only a port it can't have ends it.
server.on('error', e => { console.error(`can't listen on :${port}: ${e.message}`); if (!server.listening) process.exit(1); });
process.on('uncaughtException', e => failed('the process', e));
process.on('unhandledRejection', e => failed('a promise', e));

server.listen(port, '0.0.0.0', () => console.log(`SpaceWasters server ${SERVER_VERSION} on :${port}${origins.length ? ` (origins: ${origins.join(', ')})` : ''}`));
const stop = () => { console.log('shutting down'); close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
