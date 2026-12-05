'use strict';
/* Bloquelandia Online — servidor de salas (Node + ws).
   El anfitrión crea la sala con código + contraseña; los invitados se unen con ambos.
   El servidor guarda la lista de bloques cambiados (fuente de la verdad) y retransmite. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 8;
const HOST_GRACE_MS = 3 * 60 * 1000;     // tiempo que la sala espera a un anfitrión que se cayó
const CONFLICT_MS = 3000;                // ventana para detectar dos jugadores tocando el mismo bloque
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* ---------- archivos estáticos (en memoria, con gzip) ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const files = new Map();
(function load(dir, base) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f), url = base + f;
    if (fs.statSync(p).isDirectory()) { load(p, url + '/'); continue; }
    const raw = fs.readFileSync(p);
    files.set('/' + url, { raw, gz: zlib.gzipSync(raw, { level: 9 }), type: MIME[path.extname(f)] || 'application/octet-stream', url });
  }
})(PUB, '');

const server = http.createServer((req, res) => {
  const u = (req.url || '/').split('?')[0];
  const hdr = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (u === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain', ...hdr }); return res.end('ok'); }
  const f = files.get(u === '/' ? '/index.html' : u);
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain', ...hdr }); return res.end('No encontrado'); }
  const h = { 'Content-Type': f.type, 'Cache-Control': f.url.startsWith('vendor/') ? 'public, max-age=604800' : 'no-cache', ...hdr };
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { h['Content-Encoding'] = 'gzip'; res.writeHead(200, h); return res.end(f.gz); }
  res.writeHead(200, h); res.end(f.raw);
});

/* ---------- salas ---------- */
const rooms = new Map();
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32);
const checkPw = (room, pw) => { try { return crypto.timingSafeEqual(hashPw(pw, room.salt), room.hash) } catch (e) { return false } };
const newCode = () => { for (let n = 0; n < 50; n++) { let c = ''; for (let i = 0; i < 6; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]; if (!rooms.has(c)) return c } return null };
const cleanName = n => String(n == null ? '' : n).replace(/[^\p{L}\p{N} _.\-]/gu, '').trim().slice(0, 16) || 'Jugador';
const send = (ws, o) => { if (ws && ws.readyState === 1) { if (ws.bufferedAmount > 16e6) { ws.terminate(); return } ws.send(JSON.stringify(o)) } };
const everyone = (room, o, except) => { const s = JSON.stringify(o); for (const c of room.clients.values()) if (c.ws !== except && c.ws.readyState === 1) c.ws.send(s) };
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const num = (v, lim = 1e6) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < lim;

/* limitador de intentos de contraseña por IP */
const tries = new Map();
function tooMany(ip) { const t = tries.get(ip); return !!t && t.n >= 8 && Date.now() - t.t < 60000 }
function fail(ip) { const t = tries.get(ip); if (!t || Date.now() - t.t > 60000) tries.set(ip, { n: 1, t: Date.now() }); else t.n++ }
setInterval(() => { const now = Date.now(); for (const [k, t] of tries) if (now - t.t > 120000) tries.delete(k) }, 60000).unref();

function colorFor(room) { const used = new Set([...room.clients.values()].map(c => c.color)); for (let i = 0; i < 16; i++) if (!used.has(i)) return i; return 0 }
const peersOf = room => [...room.clients.values()].map(c => ({ id: c.id, n: c.name, c: c.color }));

function closeRoom(room, msg) {
  clearTimeout(room.timer);
  for (const c of room.clients.values()) { send(c.ws, { t: 'closed', m: msg }); try { c.ws.close() } catch (e) { } }
  rooms.delete(room.code);
}

function sleepCheck(room) {
  const n = room.sleep.size, of = room.clients.size;
  if (n && n >= of) { room.sleep.clear(); room.day = 0.02; everyone(room, { t: 'dawn' }); }   // todos acostados: amanece
  else everyone(room, { t: 'sc', n, of });
}
function applyEdits(room, a, from) {
  const n = a.length, conflict = [];
  for (let i = 0; i < n; i += 2) {
    const k = a[i], v = a[i + 1];
    room.edits.set(k, v);
    if (room.outage) room.outage.set(k, v);
    const w = room.lastW.get(k), now = Date.now();
    if (w && w.id !== from && now - w.t < CONFLICT_MS) conflict.push(k, v);
    room.lastW.set(k, { id: from, t: now });
  }
  return conflict;
}
setInterval(() => { const now = Date.now(); for (const r of rooms.values()) { if (r.lastW.size > 5000) for (const [k, w] of r.lastW) if (now - w.t > CONFLICT_MS) r.lastW.delete(k) } }, 5000).unref();

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 96 * 1024 * 1024, perMessageDeflate: { threshold: 2048, zlibDeflateOptions: { level: 3 } } });
let nextId = 1;

wss.on('connection', (ws, req) => {
  const ip = String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();
  ws.alive = true; ws.on('pong', () => { ws.alive = true });
  let me = null; // { room, id, host }

  ws.on('message', (data, isBin) => {
    if (isBin) return;
    let m; try { m = JSON.parse(data.toString()) } catch (e) { return }
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'ping') return send(ws, { t: 'pong' });

    /* ---- crear sala (anfitrión) o recuperarla tras una caída ---- */
    if (m.t === 'create') {
      if (me) return;
      if (tooMany(ip)) return send(ws, { t: 'err', m: 'Demasiados intentos. Espera un minuto.' });
      const pw = typeof m.pw === 'string' ? m.pw : '';
      if (pw.length < 4 || pw.length > 32) return send(ws, { t: 'err', m: 'La contraseña debe tener entre 4 y 32 caracteres.' });
      const mt = m.meta || {};
      if (!int(mt.seed, 0, 1e9) || !int(mt.sz, 16, 2048) || !int(mt.gv, 1, 9)) return send(ws, { t: 'err', m: 'Datos del mundo no válidos.' });
      const W = mt.sz, H = mt.gv > 1 ? 104 : 72, LIM = W * W * H;
      const e = Array.isArray(m.e) ? m.e : [], l = Array.isArray(m.l) ? m.l : [];
      if (e.length % 2 || l.length % 2) return send(ws, { t: 'err', m: 'Datos del mundo no válidos.' });
      for (let i = 0; i < e.length; i += 2) if (!int(e[i], 0, LIM - 1) || !int(e[i + 1], 0, 255)) return send(ws, { t: 'err', m: 'Datos del mundo corruptos.' });
      for (let i = 0; i < l.length; i += 2) if (!int(l[i], 0, LIM - 1) || !int(l[i + 1], 0, 255)) return send(ws, { t: 'err', m: 'Datos del mundo corruptos.' });
      const name = cleanName(m.name);
      const chests = new Map();
      for (const c of (Array.isArray(m.c) ? m.c : [])) if (Array.isArray(c) && int(c[0], 0, LIM - 1) && Array.isArray(c[1]) && c[1].length <= 54) chests.set(c[0], c[1]);

      let room = typeof m.code === 'string' ? rooms.get(m.code) : null;
      if (room) { /* el anfitrión vuelve */
        if (!checkPw(room, pw)) { fail(ip); return send(ws, { t: 'err', m: 'Contraseña incorrecta.' }) }
        if (room.host && room.host.ws.readyState === 1) return send(ws, { t: 'err', m: 'Esa sala ya tiene anfitrión conectado.' });
        clearTimeout(room.timer);
        const outage = room.outage || new Map();
        room.edits = new Map(); for (let i = 0; i < e.length; i += 2) room.edits.set(e[i], e[i + 1]);
        room.levels = new Map(); for (let i = 0; i < l.length; i += 2) room.levels.set(l[i], l[i + 1]);
        room.chests = chests;
        const merge = []; for (const [k, v] of outage) { room.edits.set(k, v); merge.push(k, v) }
        room.outage = null; room.meta = mt; room.sp = m.sp; room.day = num(m.day, 10) ? m.day : 0;
        const id = nextId++;
        const c = { ws, id, name, color: 0, host: true };
        for (const o of room.clients.values()) if (o.host) room.clients.delete(o.id);
        room.clients.set(id, c); room.host = c; me = { room, id, host: true };
        send(ws, { t: 'created', code: room.code, id, merge, peers: peersOf(room) });
        everyone(room, { t: 'hoston', id, n: name, c: 0 }, ws);
        return;
      }
      const code = newCode(); if (!code) return send(ws, { t: 'err', m: 'Servidor lleno, inténtalo más tarde.' });
      if (rooms.size >= 200) return send(ws, { t: 'err', m: 'Servidor lleno, inténtalo más tarde.' });
      const salt = crypto.randomBytes(16);
      room = { code, salt, hash: hashPw(pw, salt), meta: mt, sp: m.sp, day: num(m.day, 10) ? m.day : 0, edits: new Map(), levels: new Map(), chests, clients: new Map(), host: null, lastW: new Map(), outage: null, timer: null, sleep: new Set() };
      for (let i = 0; i < e.length; i += 2) room.edits.set(e[i], e[i + 1]);
      for (let i = 0; i < l.length; i += 2) room.levels.set(l[i], l[i + 1]);
      const id = nextId++;
      const c = { ws, id, name, color: 0, host: true };
      room.clients.set(id, c); room.host = c; rooms.set(code, room); me = { room, id, host: true };
      send(ws, { t: 'created', code, id, merge: [], peers: peersOf(room) });
      return;
    }

    /* ---- unirse (invitado) ---- */
    if (m.t === 'join') {
      if (me) return;
      if (tooMany(ip)) return send(ws, { t: 'err', m: 'Demasiados intentos. Espera un minuto.' });
      const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const room = rooms.get(code);
      if (!room || typeof m.pw !== 'string' || !checkPw(room, m.pw)) { fail(ip); return send(ws, { t: 'err', m: 'Código o contraseña incorrectos.' }) }
      if (room.clients.size >= MAX_PLAYERS) return send(ws, { t: 'err', m: 'El mundo está lleno (' + MAX_PLAYERS + ' jugadores).' });
      const id = nextId++, name = cleanName(m.name), color = colorFor(room);
      const c = { ws, id, name, color, host: false };
      const peers = peersOf(room);
      room.clients.set(id, c); me = { room, id, host: false };
      const e = []; for (const [k, v] of room.edits) e.push(k, v);
      const l = []; for (const [k, v] of room.levels) l.push(k, v);
      const ch = []; for (const [k, v] of room.chests) ch.push([k, v]);
      send(ws, { t: 'joined', id, color, meta: room.meta, sp: room.sp, day: room.day, e, l, c: ch, peers, hostOn: !!(room.host && room.host.ws.readyState === 1) });
      everyone(room, { t: 'pj', id, n: name, c: color }, ws);
      return;
    }

    if (!me) return;
    const room = me.room;

    if (m.t === 'e' && Array.isArray(m.a) && m.a.length % 2 === 0 && m.a.length <= 400000) {
      const LIM = room.meta.sz * room.meta.sz * (room.meta.gv > 1 ? 104 : 72);
      for (let i = 0; i < m.a.length; i += 2) if (!int(m.a[i], 0, LIM - 1) || !int(m.a[i + 1], 0, 255)) return;
      const conflict = applyEdits(room, m.a, me.id);
      everyone(room, { t: 'e', a: m.a }, ws);
      if (conflict.length) send(ws, { t: 'e', a: conflict });   // el último en llegar gana en todos los clientes
    } else if (m.t === 'l' && me.host && Array.isArray(m.a) && m.a.length % 2 === 0 && m.a.length <= 400000) {
      for (let i = 0; i < m.a.length; i += 2) if (!int(m.a[i], 0, 1e9) || !int(m.a[i + 1], 0, 255)) return;
      for (let i = 0; i < m.a.length; i += 2) { if (m.a[i + 1]) room.levels.set(m.a[i], m.a[i + 1]); else room.levels.delete(m.a[i]) }
      everyone(room, { t: 'l', a: m.a }, ws);
    } else if (m.t === 'c' && int(m.k, 0, 1e9) && Array.isArray(m.c) && m.c.length <= 54) {
      room.chests.set(m.k, m.c);
      everyone(room, { t: 'c', k: m.k, c: m.c }, ws);
    } else if (m.t === 'p' && num(m.x) && num(m.y) && num(m.z) && num(m.r, 1e4) && num(m.q, 1e4)) {
      everyone(room, { t: 'p', id: me.id, x: m.x, y: m.y, z: m.z, r: m.r, q: m.q, s: m.s ? 1 : 0, h: m.h | 0, a: Array.isArray(m.a) && m.a.length === 4 ? m.a.map(x => x | 0) : undefined }, ws);
    } else if (m.t === 'd' && me.host && num(m.d, 10)) {
      room.day = m.d; everyone(room, { t: 'd', d: m.d }, ws);
    } else if (m.t === 'sp' && me.host && Array.isArray(m.sp)) {
      room.sp = m.sp;
    } else if (m.t === 'dr' && Array.isArray(m.a) && m.a.length <= 60) {
      /* objetos que caen al suelo: se validan y se reenvían a los demás (o = quién los generó) */
      const out = [];
      for (const r of m.a) {
        if (!r || typeof r.g !== 'string' || r.g.length > 40 || !int(r.i, 1, 1000) || !num(r.x) || !num(r.y) || !num(r.z)) continue;
        out.push({ g: r.g, i: r.i, x: r.x, y: r.y, z: r.z, n: int(r.n, 1, 255) ? r.n : 1, m: int(r.m, 0, 1e6) ? r.m : 0,
          vx: num(r.vx, 100) ? r.vx : 0, vy: num(r.vy, 100) ? r.vy : 0, vz: num(r.vz, 100) ? r.vz : 0, l: num(r.l, 1000) ? r.l : 300, th: r.th ? 1 : 0, o: me.id });
      }
      if (out.length) everyone(room, { t: 'dr', a: out }, ws);
    } else if (m.t === 'dx' && typeof m.g === 'string' && m.g.length <= 40) {
      everyone(room, { t: 'dx', g: m.g }, ws);
    } else if (m.t === 'du' && typeof m.g === 'string' && m.g.length <= 40 && int(m.n, 1, 255)) {
      everyone(room, { t: 'du', g: m.g, n: m.n }, ws);
    } else if (m.t === 'sl') {
      if (m.on) room.sleep.add(me.id); else room.sleep.delete(me.id);
      sleepCheck(room);
    } else if (m.t === 'close' && me.host) {
      closeRoom(room, 'El anfitrión cerró el mundo online.');
    }
  });

  ws.on('close', () => {
    if (!me) return;
    const room = me.room;
    if (!rooms.has(room.code) || !room.clients.has(me.id)) return;
    room.clients.delete(me.id);
    room.sleep.delete(me.id); if (room.sleep.size && room.clients.size) sleepCheck(room);
    if (me.host) {
      room.host = null; room.outage = new Map();
      everyone(room, { t: 'hostoff' });
      clearTimeout(room.timer);
      room.timer = setTimeout(() => closeRoom(room, 'El anfitrión no volvió. El mundo online se cerró.'), HOST_GRACE_MS);
    } else {
      everyone(room, { t: 'pq', id: me.id });
    }
  });
  ws.on('error', () => { });
});

/* latido: corta conexiones muertas y mantiene vivo el proxy de Render */
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue } ws.alive = false; try { ws.ping() } catch (e) { } } }, 25000).unref();

server.listen(PORT, () => console.log('Bloquelandia Online escuchando en el puerto ' + PORT));
module.exports = { server, wss, rooms };
