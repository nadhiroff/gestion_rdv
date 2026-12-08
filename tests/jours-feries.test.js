// Jours fériés ajoutés par l'admin (chaque année / une seule fois).
// Lancer : ADMIN_CODE_TEST=xxxx node tests/jours-feries.test.js (API et base LOCALES)
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { call, adminClient } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  const clean = () => db.query("DELETE FROM jours_feries WHERE nom LIKE 'TESTJF%'");
  await clean();
  try {
    console.log('Ajout');
    const a = await A.call('POST', '/admin/jours-feries', { nom: 'TESTJF Tabaski', date: '2027-05-16', annuel: false });
    ok(a.s === 201 && a.j.annuel === false, `fête à date variable (une fois) → ${a.s}`);
    const b = await A.call('POST', '/admin/jours-feries', { nom: 'TESTJF Fête locale', date: '2026-06-20', annuel: true });
    ok(b.s === 201 && b.j.annuel === true, `fête annuelle → ${b.s}`);
    const list = (await A.call('GET', '/admin/jours-feries')).j.filter((h) => /^TESTJF/.test(h.nom));
    ok(list.length === 2 && list.some((h) => h.date === '2027-05-16' && !h.annuel), `liste : ${list.map((h) => `${h.nom} ${h.date}${h.annuel ? ' (annuel)' : ''}`).join(', ')}`);

    console.log('Doublons et validation');
    ok((await A.call('POST', '/admin/jours-feries', { nom: 'TESTJF Autre', date: '2031-06-20', annuel: true })).s === 409, 'même jour/mois qu’un jour annuel → 409');
    ok((await A.call('POST', '/admin/jours-feries', { nom: 'TESTJF Double', date: '2027-05-16' })).s === 409, 'même date exacte → 409');
    ok((await A.call('POST', '/admin/jours-feries', { nom: '', date: '2027-01-01' })).s === 400, 'nom vide → 400');
    ok((await A.call('POST', '/admin/jours-feries', { nom: 'TESTJF X', date: '2027-02-30' })).s === 400, 'date impossible → 400');
    ok((await A.call('POST', '/admin/jours-feries', { nom: 'x'.repeat(121), date: '2027-01-02' })).s === 400, 'nom trop long → 400');
    const xss = await A.call('POST', '/admin/jours-feries', { nom: 'TESTJF <img src=x onerror=alert(1)>', date: '2027-03-03' });
    ok(xss.s === 201, 'nom avec balises accepté tel quel (il est échappé à l’affichage)');

    console.log('Sécurité');
    ok((await call('GET', '/admin/jours-feries')).s === 401, 'visiteur → 401 en lecture');
    ok((await call('POST', '/admin/jours-feries', { nom: 'TESTJF pirate', date: '2027-04-04' })).s === 401, 'visiteur → 401 en ajout');

    console.log('Suppression');
    ok((await A.call('DELETE', `/admin/jours-feries/${a.j.id}`)).s === 200, 'suppression → 200');
    ok((await A.call('DELETE', `/admin/jours-feries/${a.j.id}`)).s === 404, 'deuxième suppression → 404');
    const [[bl]] = await db.query("SELECT COUNT(*) n FROM blocked_dates WHERE motif LIKE 'TESTJF%'");
    ok(Number(bl.n) === 0, 'aucun jour bloqué automatiquement');
  } finally { await clean(); await db.end(); }
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0));
})().catch((e) => { console.error(e); process.exit(1); });
