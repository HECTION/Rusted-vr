'use strict';
// VR lobby server: serves index.html AND runs the shared lobby (max 10 players) on the same address.
// Anyone who opens the page is connected automatically. No codes, no menus.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 10;
const HTML_PATH = path.join(__dirname, 'index.html');

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(HTML_PATH, (err, data) => {
      if (err) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('index.html must sit next to server.js'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(data);
    });
  } else if (url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok ' + players.size + '/' + MAX_PLAYERS);
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  }
});

const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 });
const players = new Map();   // id -> { id, ws, p, dirty, cos, rgb, vote, alive, last, count }
let nextId = 1;

// ---- shared state ----
const vote = { votes: [0, 0, 0], timer: 0, winner: -1, banner: 0 };
const gun = { owner: null, held: false, p: null, a: true };   // owner = the player simulating the gun

const isNums = (a, n) => Array.isArray(a) && a.length === n && a.every((v) => typeof v === 'number' && Number.isFinite(v));
const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const broadcast = (obj, exceptId) => { const s = JSON.stringify(obj); for (const p of players.values()) if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(s); };

function tally() { vote.votes = [0, 0, 0]; for (const p of players.values()) if (p.vote >= 0) vote.votes[p.vote]++; }
function voteMsg(p) { return { t: 'vote', votes: vote.votes, timer: Math.round(vote.timer * 10) / 10, winner: vote.winner, banner: Math.round(vote.banner * 10) / 10, mine: p.vote }; }
function broadcastVote() { for (const p of players.values()) send(p.ws, voteMsg(p)); }
function gunOwnerMsg() { return { t: 'gunowner', id: gun.owner, held: gun.held }; }

function removePlayer(id) {
  const p = players.get(id);
  if (!p) return;
  players.delete(id);
  broadcast({ t: 'leave', id });
  tally();
  if (!vote.votes.some((v) => v > 0) && vote.banner <= 0) vote.timer = 0;
  broadcastVote();
  if (gun.owner === id) {   // hand the gun over to someone still here
    gun.held = false;
    const next = players.values().next().value;
    gun.owner = next ? next.id : null;
    if (!next) { gun.p = null; gun.a = true; }
    broadcast(gunOwnerMsg());
  }
}

wss.on('connection', (ws) => {
  if (players.size >= MAX_PLAYERS) { send(ws, { t: 'full', max: MAX_PLAYERS }); ws.close(); return; }
  const me = { id: nextId++, ws, p: null, dirty: false, cos: [], rgb: null, vote: -1, alive: true, last: Date.now(), count: 0 };
  players.set(me.id, me);
  const others = [];
  for (const o of players.values()) if (o.id !== me.id) others.push({ id: o.id, p: o.p, cos: o.cos, rgb: o.rgb });
  send(ws, { t: 'hello', id: me.id, max: MAX_PLAYERS, others, vote: voteMsg(me), gun: { owner: gun.owner, held: gun.held, p: gun.p } });
  broadcast({ t: 'join', id: me.id }, me.id);

  ws.on('pong', () => { me.alive = true; });
  ws.on('message', (data) => {
    me.last = Date.now();
    if (++me.count > 300) return;   // flood guard (reset every second)
    let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    switch (m.t) {
      case 's':   // body pose: head + 2 hands + fingers + lost-limb bits
        if (isNums(m.p, 32)) { me.p = m.p; me.dirty = true; }
        break;
      case 'cos':
        if (Array.isArray(m.worn) && m.worn.length <= 8 && m.worn.every((x) => typeof x === 'string' && /^[a-z0-9_-]{1,24}$/i.test(x))) {
          me.cos = m.worn; broadcast({ t: 'cos', id: me.id, worn: me.cos }, me.id);
        }
        break;
      case 'col':
        if (isNums(m.rgb, 3)) { me.rgb = m.rgb.map((v) => Math.min(10, Math.max(1, Math.round(v)))); broadcast({ t: 'col', id: me.id, rgb: me.rgb }, me.id); }
        break;
      case 'vote': {
        const i = m.i | 0;
        if (i < 0 || i > 2 || vote.banner > 0) break;
        me.vote = me.vote === i ? -1 : i;
        tally();
        if (!vote.votes.some((v) => v > 0)) vote.timer = 0; else if (vote.timer <= 0) vote.timer = 30;
        broadcastVote();
        break;
      }
      case 'shot':
        if (isNums(m.o, 3) && isNums(m.d, 3)) broadcast({ t: 'shot', id: me.id, o: m.o, d: m.d }, me.id);
        break;
      case 'grab':
        if (gun.held && gun.owner !== me.id) { send(ws, { t: 'grabno' }); send(ws, gunOwnerMsg()); }
        else { gun.owner = me.id; gun.held = true; gun.a = false; broadcast(gunOwnerMsg()); }
        break;
      case 'g':   // gun pose from whoever is simulating it
        if (gun.owner === me.id && isNums(m.p, 7)) {
          gun.p = m.p; gun.held = !!m.h; gun.a = !!m.a;
          broadcast({ t: 'g', p: m.p, h: m.h ? 1 : 0, a: m.a ? 1 : 0 }, me.id);
        }
        break;
    }
  });
  ws.on('close', () => removePlayer(me.id));
  ws.on('error', () => removePlayer(me.id));
});

// Player poses go out 20 times a second in one batched message
setInterval(() => {
  const dirty = [];
  for (const p of players.values()) if (p.dirty && p.p) { dirty.push([p.id, p.p]); p.dirty = false; }
  if (!dirty.length) return;
  for (const p of players.values()) {
    const s = dirty.filter((d) => d[0] !== p.id);
    if (s.length) send(p.ws, { t: 'u', s });
  }
}, 50);

// Vote countdown (30 s after the first vote, then the winner shows for 4 s and votes reset)
setInterval(() => {
  if (vote.timer > 0) {
    const before = Math.ceil(vote.timer);
    vote.timer -= 0.1;
    if (vote.timer <= 0) {
      vote.timer = 0;
      vote.winner = vote.votes.indexOf(Math.max(...vote.votes));
      vote.banner = 4;
      broadcastVote();
    } else if (Math.ceil(vote.timer) !== before) broadcastVote();
  } else if (vote.banner > 0) {
    vote.banner -= 0.1;
    if (vote.banner <= 0) {
      vote.banner = 0; vote.winner = -1;
      for (const p of players.values()) p.vote = -1;
      tally(); broadcastVote();
    }
  }
}, 100);

// Heartbeat: drop dead / silent connections so slots free up; reset flood counters
setInterval(() => { for (const p of players.values()) p.count = 0; }, 1000);
setInterval(() => {
  const now = Date.now();
  for (const p of [...players.values()]) {
    if (!p.alive || now - p.last > 30000) { try { p.ws.terminate(); } catch (e) { /* gone */ } removePlayer(p.id); continue; }
    p.alive = false; try { p.ws.ping(); } catch (e) { /* gone */ }
  }
}, 15000);

server.listen(PORT, () => console.log('VR lobby running on port ' + PORT + ' (max ' + MAX_PLAYERS + ' players)'));
