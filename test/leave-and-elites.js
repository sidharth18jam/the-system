// Leaving mid-game (forfeit), the host calling the election early, and the host's
// Elites on/off switch. Engine checks first, then the same flows over real sockets.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { io } = require('socket.io-client');
const { SystemGame } = require('../server/game');

let passed = 0;
const procs = [];
function assert(cond, msg) {
  if (!cond) {
    console.error('  ✘', msg);
    procs.forEach((p) => p.kill('SIGKILL'));
    process.exit(1);
  }
  passed++;
  console.log('  ✔', msg);
}
function expectThrow(fn, msg) {
  try {
    fn();
  } catch {
    return assert(true, msg);
  }
  assert(false, msg);
}
process.on('exit', () => procs.forEach((p) => p.kill('SIGKILL')));

function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const RES4 = ['funds', 'clout', 'media', 'trust'];
function clearDiscard(g) {
  if (g.phase !== 'DISCARD') return;
  const p = g.activePlayer;
  const d = { funds: 0, clout: 0, media: 0, trust: 0 };
  let left = g.discardRequired;
  for (const r of RES4.slice().sort((a, b) => p.resources[b] - p.resources[a])) {
    const take = Math.min(left, p.resources[r]);
    d[r] = take;
    left -= take;
    if (!left) break;
  }
  g.discardResources(p.id, d);
}
function newGame(n, opts) {
  const infos = Array.from({ length: n }, (_, i) => ({ id: String.fromCharCode(97 + i), name: 'P' + (i + 1) }));
  return new SystemGame(infos, seededRng(7), 'standard', opts);
}
function finishSetup(g) {
  for (const p of g.players) while (p.startingPicksRemaining > 0) g.pickStartingResource(p.id, 'funds');
}
// Play the active player's turn with no moves: answer, discard if asked, end.
function passTurn(g) {
  const id = g.activePlayer.id;
  if (g.phase === 'POLICY') g.answerPolicy(id, 'a');
  clearDiscard(g);
  g.endTurn(id);
  if (g.phase === 'GERRYMANDER') g.skipGerrymander(id);
}
function plant(g, zone, pid, n) {
  const spots = g.emptyNormalIndices(zone);
  for (let i = 0; i < n; i++) zone.slots[spots[i]] = pid;
}

function engineTests() {
  console.log('Engine: forfeit, call the election, elites off');

  // Leaving on your own turn passes the turn on, and the seat is skipped from then on.
  let g = newGame(3);
  finishSetup(g);
  const [p1, p2, p3] = g.players;
  g.answerPolicy(p1.id, 'a');
  clearDiscard(g);
  g.tradeOffers.push({ id: 't1', from: p1.id, to: p2.id, give: {}, want: {} });
  g.forfeit(p1.id);
  assert(p1.forfeited, 'a leaving player is marked as forfeited');
  assert(g.activePlayer.id === p2.id && g.phase === 'POLICY', 'leaving on your turn hands the turn to the next player');
  assert(g.tradeOffers.length === 0, "the leaver's open trade offers are withdrawn");
  passTurn(g);
  assert(g.activePlayer.id === p3.id, 'play continues to the next seat');
  passTurn(g);
  assert(g.activePlayer.id === p2.id, "the leaver's seat is skipped when the order comes round");
  expectThrow(() => g.proposeTrade(p2.id, p1.id, { funds: 1 }, { clout: 1 }), 'no trading with a player who left');
  assert(g.serialize(p2.id).players.find((p) => p.id === p1.id).forfeited === true, 'clients are told who left');

  // Leaving during setup doesn't hold up the start.
  g = newGame(3);
  g.forfeit(g.players[2].id);
  for (const p of g.players.slice(0, 2)) while (p.startingPicksRemaining > 0) g.pickStartingResource(p.id, 'funds');
  assert(g.phase === 'POLICY', 'the game starts once everyone still playing has picked');

  // A leaver who is the first seat during setup is skipped when play begins.
  g = newGame(3);
  const first = g.players[0];
  g.forfeit(first.id);
  for (const p of g.players.slice(1)) while (p.startingPicksRemaining > 0) g.pickStartingResource(p.id, 'funds');
  assert(g.activePlayer.id !== first.id, 'a first seat that left never gets a turn');

  // Down to one player: the election is called, and the leaver can't win it.
  g = newGame(2);
  finishSetup(g);
  const [a, b] = g.players;
  plant(g, g.zones[0], a.id, g.zones[0].majority);
  g.checkMajority(g.zones[0]);
  g.forfeit(a.id);
  assert(g.phase === 'GAME_OVER', 'when only one player is left the game ends');
  assert(g.winnerIds.length === 1 && g.winnerIds[0] === b.id, 'a player who left cannot win, even with more votes');
  assert(a.score > 0, "the leaver's votes are still counted and shown");

  // An auction doesn't wait on someone who left.
  g = newGame(3);
  finishSetup(g);
  g.forfeit(g.players[2].id);
  g.startAuction({ card: { id: 'x', voters: 2 }, triggeredBy: g.activePlayer.id });
  assert(g.auction.passed.has(g.players[2].id), 'a player who left is out of every auction from the start');

  // A conspiracy aimed at someone who left resolves without a reaction window.
  g = newGame(3);
  finishSetup(g);
  const victim = g.players[1];
  g.phase = 'REACTION';
  g.reactionContext = {
    conspiracy: { id: 'c', title: 'Test', effect: { type: 'noop' } },
    byId: g.players[0].id,
    victimId: victim.id,
    targetSpec: null,
    resumePhase: 'ACTION',
  };
  g.pendingReaction = { victimId: victim.id };
  g.commitConspiracy = () => {};
  victim.forfeited = true;
  g.settleForfeits();
  assert(g.phase === 'ACTION' && !g.reactionContext, 'a pending reaction from a player who left is passed for them');

  // The host calls it early: the board is scored as it stands.
  g = newGame(3);
  finishSetup(g);
  const lead = g.players[1];
  plant(g, g.zones[0], lead.id, g.zones[0].majority);
  g.checkMajority(g.zones[0]);
  g.callElection('Host');
  assert(g.phase === 'GAME_OVER', 'calling the election ends the game');
  assert(g.winnerIds.includes(lead.id), 'the player holding the most majorities wins');
  expectThrow(() => g.callElection('Host'), 'an election cannot be called twice');

  // Elites off.
  g = newGame(3, { elites: false });
  finishSetup(g);
  const m = g.players[0];
  m.manifesto = { mogul: 3, boss: 0, icon: 3, believer: 0 };
  assert(g.activeElites(m.id).length === 0, 'with elites off, a qualifying manifesto unlocks nothing');
  const s = g.serialize(m.id);
  assert(s.elitesOff === true && s.eliteCatalog.length === 0, 'clients get no elite catalogue, so the panel hides');
  assert(SystemGame.restore(g.snapshot()).activeElites(m.id).length === 0, 'the setting survives a server restart');
  const on = newGame(3);
  on.players[0].manifesto = { mogul: 3, boss: 0, icon: 3, believer: 0 };
  assert(on.activeElites(on.players[0].id).length > 0, 'elites stay on by default');
}

// ---------- over real sockets ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function get(url) {
  return new Promise((resolve) => {
    http.get(url, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', () => resolve(0));
  });
}
async function startServer() {
  const port = 3190;
  const proc = spawn('node', [path.join(__dirname, '../server/index.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      SOCKET_EVENT_MAX: '100000',
      STATE_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'leave-')), 'state.json'),
    },
    stdio: 'ignore',
  });
  procs.push(proc);
  const url = `http://localhost:${port}`;
  for (let i = 0; i < 50; i++) {
    if ((await get(`${url}/healthz`)) === 200) return url;
    await sleep(100);
  }
  throw new Error('server did not start');
}
function connect(url) {
  return new Promise((resolve, reject) => {
    const s = io(url, { transports: ['websocket'], forceNew: true, reconnection: false });
    s.latest = null;
    s.on('lobbyState', (x) => (s.latest = x));
    s.on('gameState', (x) => (s.latest = x));
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}
const call = (s, ev, data) => new Promise((r) => s.emit(ev, data, r));
const nextError = (s) => new Promise((r) => s.once('errorMsg', r));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(25);
  }
  return false;
}

async function socketTests() {
  console.log('Sockets: leave room, host handover, elites switch, call the election');
  const url = await startServer();
  const [h, x, y] = await Promise.all([connect(url), connect(url), connect(url)]);
  const { code } = await call(h, 'createRoom', { name: 'Host' });
  await call(x, 'joinRoom', { code, name: 'Xan' });
  await call(y, 'joinRoom', { code, name: 'Yu' });

  const err = nextError(x);
  x.emit('setElites', { on: false });
  assert(/host/i.test(await err), 'only the host can switch elites');
  h.emit('setElites', { on: false });
  assert(await until(() => y.latest && y.latest.elites === false), 'everyone in the lobby sees elites switched off');

  // A fourth player joins and leaves from the lobby: their seat frees at once.
  const z = await connect(url);
  await call(z, 'joinRoom', { code, name: 'Zed' });
  await until(() => h.latest && h.latest.players.length === 4);
  await call(z, 'leaveRoom', {});
  assert(await until(() => h.latest.players.length === 3), 'leaving the lobby frees the seat straight away');
  z.close();

  h.emit('startGame', { mode: 'standard' });
  assert(await until(() => x.latest && x.latest.phase), 'the game starts');
  assert(x.latest.elitesOff === true && x.latest.eliteCatalog.length === 0, 'a game started with elites off has none');

  const err2 = nextError(x);
  x.emit('callElection');
  assert(/host/i.test(await err2), 'only the host can call the election');

  // The host leaves mid-game: they forfeit and the host role passes on.
  const hostPid = h.latest.you;
  await call(h, 'leaveRoom', {});
  assert(
    await until(() => x.latest.players.find((p) => p.id === hostPid).forfeited),
    'a host who leaves mid-game forfeits'
  );
  assert(await until(() => x.latest.youAreHost || y.latest.youAreHost), 'the host role passes to a remaining player');
  const newHost = x.latest.youAreHost ? x : y;
  newHost.emit('callElection');
  assert(await until(() => x.latest.phase === 'GAME_OVER'), 'the new host can call the election');
  assert(!x.latest.winnerIds.includes(hostPid), 'the player who left is not among the winners');
  [h, x, y].forEach((s) => s.close());
}

(async () => {
  console.log('Running leave / call election / elites switch tests...');
  engineTests();
  await socketTests();
  console.log(`All leave + elites tests passed (${passed} assertions).`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
