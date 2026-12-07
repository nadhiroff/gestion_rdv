// Test de charge (phase 9) — parcours réels, LOCAL UNIQUEMENT (jamais la production).
// Usage : ADMIN_CODE_TEST=xxxx node tests/load.js <utilisateurs> <durée_s> [sockets]
//  - chaque utilisateur virtuel enchaîne : calendrier du mois -> créneaux d'un jour -> (15 %) réservation -> (3 %) annulation,
//    avec 1 à 3 s de réflexion entre deux actions ;
//  - [sockets] connexions WebSocket ouvertes en plus (visiteurs qui regardent la page) ;
//  - à la fin : contrôle en base (doublons, chevauchements, maximum journalier dépassé) puis nettoyage.
const path = require('path');
const fs = require('fs');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { io } = require(R + 'node_modules/socket.io-client');
let Agent, setGlobalDispatcher; try { ({ Agent, setGlobalDispatcher } = require('undici')); } catch {}
const { dbConfig } = require(R + 'db-config');
const { adminClient } = require('./lib');

const VUS = Number(process.argv[2] || 100), DUR = Number(process.argv[3] || 30), SOCKETS = Number(process.argv[4] || 0);
const BASE = process.env.API || 'http://localhost:4000';
const SERVER_PID = Number(process.env.SERVER_PID || 0);
if (setGlobalDispatcher && Agent) setGlobalDispatcher(new Agent({ connections: 2000, pipelining: 1, keepAliveTimeout: 10000 }));

const lat = { month: [], slots: [], book: [], cancel: [] };
const codes = {}; let errors = 0, sent = 0;
let ipSeq = 1, telSeq = 50000000;
const days = []; for (let d = 1; d <= 28; d++) { const iso = `2029-03-${String(d).padStart(2, '0')}`; if (new Date(iso + 'T12:00:00Z').getUTCDay() !== 0) days.push(iso); }
const tokens = [];
async function req(kind, method, p, body) {
  const t = performance.now(); sent++;
  try {
    const r = await fetch(BASE + '/api' + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}` }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    lat[kind].push(performance.now() - t);
    codes[r.status] = (codes[r.status] || 0) + 1;
    if (r.status >= 500 || r.status === 429) errors++;
    return { s: r.status, j };
  } catch (e) { errors++; codes.reseau = (codes.reseau || 0) + 1; return { s: 0, j: {} }; }
}
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function vu(stopAt) {
  await sleep(Math.random() * 2000); // arrivée progressive
  while (Date.now() < stopAt) {
    const day = days[Math.floor(Math.random() * days.length)];
    await req('month', 'GET', '/public/month?year=2029&month=2');
    const sl = await req('slots', 'GET', `/public/slots?date=${day}`);
    if (Math.random() < 0.15 && sl.j.slots && sl.j.slots.length) {
      const h = sl.j.slots[Math.floor(Math.random() * sl.j.slots.length)].heure;
      const b = await req('book', 'POST', '/bookings', { civilite: 'Mme', date: day, heure: h, nom: 'TESTLOAD', prenom: 'V', tel: '+229 01 ' + (telSeq++), email: `load${telSeq}@example.invalid` });
      if (b.s === 201) tokens.push(b.j.id);
    }
    await sleep(1000 + Math.random() * 2000);
  }
}
function cpuSample() {
  if (!SERVER_PID) return null;
  try { const st = fs.readFileSync(`/proc/${SERVER_PID}/stat`, 'utf8').split(') ')[1].split(' '); const rss = Number(fs.readFileSync(`/proc/${SERVER_PID}/statm`, 'utf8').split(' ')[1]) * 4096; return { cpu: Number(st[11]) + Number(st[12]), rss }; } catch { return null; }
}

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  const s0 = (await A.call('GET', '/admin/slot-settings')).j;
  const g0 = (await A.call('GET', '/admin/settings')).j;
  await db.query("DELETE FROM bookings WHERE nom='TESTLOAD'");
  await A.call('PUT', '/admin/slot-settings', { ...s0, sep_active: true, client_choisit_heure: true, client_choisit_responsable: false, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '17:00', pause_debut: '', pause_fin: '', version: s0.version });
  await A.call('PUT', '/admin/settings', { responsable_nom: g0.responsable_nom, responsable_email: g0.responsable_email, max_par_jour: 20, jours_fermes: g0.jours_fermes, version: g0.version });
  const restore = async () => {
    await db.query("DELETE FROM bookings WHERE nom='TESTLOAD'");
    const cur = (await A.call('GET', '/admin/slot-settings')).j; await A.call('PUT', '/admin/slot-settings', { ...s0, version: cur.version });
    const g1 = (await A.call('GET', '/admin/settings')).j; await A.call('PUT', '/admin/settings', { responsable_nom: g0.responsable_nom, responsable_email: g0.responsable_email, max_par_jour: g0.max_par_jour, jours_fermes: g0.jours_fermes, version: g1.version });
  };
  process.on('uncaughtException', async (e) => { console.error(e); await restore().catch(() => {}); process.exit(1); });
  const socks = []; let sockOk = 0, sockMsgs = 0;
  for (let i = 0; i < SOCKETS; i++) {
    const s = io(BASE, { path: '/socket.io', transports: ['websocket'], reconnection: false, forceNew: true });
    s.on('connect', () => sockOk++); s.on('changed', () => sockMsgs++); socks.push(s);
    if (i % 200 === 199) await sleep(200);
  }
  if (SOCKETS) await sleep(3000);
  const c0 = cpuSample(), t0 = Date.now();
  let maxThreads = 0;
  const mon = setInterval(async () => { try { const [[r]] = await db.query("SHOW STATUS LIKE 'Threads_connected'"); maxThreads = Math.max(maxThreads, Number(r.Value)); } catch {} }, 1000);
  const stopAt = Date.now() + DUR * 1000;
  await Promise.all(Array.from({ length: VUS }, () => vu(stopAt)));
  // annulations (3 % des réservations réussies, en parallèle)
  const toCancel = tokens.slice(0, Math.ceil(tokens.length * 0.03));
  const [tk] = toCancel.length ? await db.query('SELECT cancel_token t FROM bookings WHERE id IN (?)', [toCancel]) : [[]];
  await Promise.all(tk.map((x) => req('cancel', 'POST', `/public/cancel/${x.t}`)));
  clearInterval(mon);
  const elapsed = (Date.now() - t0) / 1000, c1 = cpuSample();
  // ---------- contrôles d'intégrité en base ----------
  const [[{ dup }]] = await db.query("SELECT COUNT(*) dup FROM (SELECT slot_key FROM bookings WHERE nom='TESTLOAD' AND slot_key IS NOT NULL GROUP BY slot_key HAVING COUNT(*)>1) x");
  const [[{ nover }]] = await db.query(`SELECT COUNT(*) nover FROM bookings a JOIN bookings b ON a.date=b.date AND a.id<b.id AND a.responsable_id=b.responsable_id
     WHERE a.nom='TESTLOAD' AND b.nom='TESTLOAD' AND a.status IN ('pending','accepted') AND b.status IN ('pending','accepted')
     AND a.heure_debut < ADDTIME(b.heure_debut,SEC_TO_TIME(b.duree*60)) AND b.heure_debut < ADDTIME(a.heure_debut,SEC_TO_TIME(a.duree*60))`);
  const [[{ maxd }]] = await db.query("SELECT COALESCE(MAX(n),0) maxd FROM (SELECT date, COUNT(*) n FROM bookings WHERE nom='TESTLOAD' AND status IN ('pending','accepted') GROUP BY date) x");
  const [[{ total }]] = await db.query("SELECT COUNT(*) total FROM bookings WHERE nom='TESTLOAD' AND status IN ('pending','accepted')");
  const all = [].concat(...Object.values(lat));
  const res = {
    utilisateurs: VUS, duree_s: Math.round(elapsed), requetes: sent, req_par_s: Math.round(sent / elapsed),
    p50_ms: Math.round(pct(all, 50)), p95_ms: Math.round(pct(all, 95)), p99_ms: Math.round(pct(all, 99)),
    reservation_p95_ms: Math.round(pct(lat.book, 95)), erreurs_pct: +(errors / Math.max(sent, 1) * 100).toFixed(2), codes,
    reservations_ok: total, doublons: dup, chevauchements: nover, max_jour_observe: maxd, max_jour_autorise: 20,
    sockets: SOCKETS ? `${sockOk}/${SOCKETS} connectés, ${sockMsgs} notifications reçues` : '-',
    cpu_serveur_pct: c0 && c1 ? Math.round(((c1.cpu - c0.cpu) / 100) / elapsed * 100) : null,
    ram_serveur_mo: c1 ? Math.round(c1.rss / 1048576) : null, connexions_mysql_max: maxThreads,
  };
  console.log(JSON.stringify(res));
  socks.forEach((s) => s.close());
  await restore();
  await db.end();
  process.exit(dup || nover || maxd > 20 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
