// Non-régression des fonctions existantes (réservation, règles anti-abus, annulation, rétablir, acceptation).
// Lancer : node tests/regression.test.js   (API locale sur :4000, base LOCALE — jamais la production)
// Les données créées portent le nom « TESTREG » et sont supprimées à la fin.
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');

if (!process.env.ADMIN_CODE_TEST) { console.error('Définissez ADMIN_CODE_TEST (code admin de la base LOCALE) : ADMIN_CODE_TEST=xxxx node '+process.argv[1]); process.exit(2); }
const B = (process.env.API || 'http://localhost:4000') + '/api';
let ip = 1, pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const call = async (m, p, b, t) => {
  const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.7.${Math.floor(ip / 250)}.${ip++ % 250}`, ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: b == null ? undefined : JSON.stringify(b) });
  let j = {}; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const book = (date, who, extra = {}) => call('POST', '/bookings', { date, nom: 'TESTREG', prenom: who, tel: '+229 01 ' + String(10000000 + [...who].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 89999999, 7)), email: `${who.toLowerCase()}@example.invalid`, ...extra });

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const clean = async () => { await db.query("DELETE FROM bookings WHERE nom='TESTREG'"); await db.query("DELETE FROM date_overrides WHERE motif='__TESTREG__'"); };
  await clean();
  const tok = (await call('POST', '/admin/login', { code: process.env.ADMIN_CODE_TEST })).j.token;
  ok(!!tok, 'connexion admin');
  const idOf = async (who) => (await db.query("SELECT id, cancel_token, status FROM bookings WHERE email=? ORDER BY id DESC LIMIT 1", [`${who.toLowerCase()}@example.invalid`]))[0][0];
  const D = '2027-09-06', D2 = '2027-09-07', D3 = '2027-09-08';
  await db.query("INSERT INTO date_overrides (date_debut,date_fin,max_par_jour,motif) VALUES (?,?,2,'__TESTREG__')", [D3, D3]);

  console.log('Réservation');
  ok((await book(D, 'Alpha')).s === 201, 'demande valide → 201');
  ok((await book(D, 'Alpha')).s === 409, 'même personne, 2e demande → 409 (une seule à la fois)');
  ok((await book(D, 'Bravo', { email: 'x' })).s === 400, 'email invalide → 400');
  ok((await book('2020-01-01', 'Charlie')).s === 400, 'date passée → 400');

  console.log('Maximum par jour sous concurrence (règle spéciale max 2, 10 demandes simultanées)');
  const rs = await Promise.all(['Ca', 'Cb', 'Cc', 'Cd', 'Ce', 'Cf', 'Cg', 'Ch', 'Ci', 'Cj'].map((w) => book(D3, w)));
  const [[{ n }]] = await db.query("SELECT COUNT(*) n FROM bookings WHERE date=? AND nom='TESTREG' AND status IN ('pending','accepted')", [D3]);
  ok(n === 2, `places prises : ${n} (attendu 2) — ${rs.filter((r) => r.s === 201).length} acceptées, ${rs.filter((r) => r.s === 409).length} refusées`);

  console.log('Refus, même jour, rétablir');
  const a = await idOf('Alpha');
  ok((await call('PATCH', `/admin/bookings/${a.id}`, { status: 'rejected' }, tok)).s === 200, 'refus admin');
  const again = await book(D, 'Alpha', { prenom: 'AutreNom' });
  ok(again.s === 409 && again.j.code === 'DEJA_TRAITE_CE_JOUR', 'refusé → ne peut pas redemander le même jour');
  ok((await call('POST', `/admin/bookings/${a.id}/restore`, {}, tok)).s === 200, '« Rétablir » → en attente');

  console.log('Acceptation et conflit (même responsable)');
  ok((await call('PATCH', `/admin/bookings/${a.id}`, { status: 'accepted', heure_debut: '09:00', duree: 60 }, tok)).s === 200, 'acceptation 09:00–10:00');
  await book(D, 'Delta');
  const d = await idOf('Delta');
  ok((await call('PATCH', `/admin/bookings/${d.id}`, { status: 'accepted', heure_debut: '09:30', duree: 30 }, tok)).s === 409, 'chevauchement 09:30 → 409');
  ok((await call('PATCH', `/admin/bookings/${d.id}`, { status: 'accepted', heure_debut: '10:00', duree: 30 }, tok)).s === 200, '10:00 (juste après) → 200');
  ok((await call('PATCH', `/admin/bookings/${d.id}`, { status: 'accepted', heure_debut: '10:00', duree: 'abc' }, tok)).s === 400, 'durée invalide → 400');

  console.log('Annulation par le client');
  await book(D2, 'Echo');
  const e = await idOf('Echo');
  const g = await call('GET', `/public/cancel/${e.cancel_token}`);
  ok(g.s === 200 && g.j.peutAnnuler === true && !('email' in g.j), 'consultation du lien (sans données sensibles)');
  ok((await call('POST', `/public/cancel/${e.cancel_token}`)).s === 200, 'annulation');
  ok((await call('POST', `/public/cancel/${e.cancel_token}`)).s === 409, '2e annulation → 409');
  ok((await call('GET', '/public/cancel/' + 'f'.repeat(64))).s === 404, 'lien inconnu → 404');

  console.log('Pages et API publiques');
  ok((await call('GET', '/public/month?year=2027&month=8')).s === 200, 'calendrier du mois');
  const pub = (await call('GET', '/public/blocked-dates')).j;
  ok(Array.isArray(pub) && pub.every((b) => !('created_at' in b)), 'périodes bloquées publiques : uniquement dates et motif');
  ok((await call('GET', '/admin/bookings')).s === 401, 'liste des rendez-vous sans connexion → 401');

  await clean(); await db.end();
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
