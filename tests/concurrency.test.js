// Concurrence (phase 5). Lancer : ADMIN_CODE_TEST=xxxx node tests/concurrency.test.js (API et base LOCALES)
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { call, adminClient } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const tel = (i) => '+229 01 ' + String(20000000 + i);

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const clean = async () => { await db.query("DELETE FROM bookings WHERE nom='TESTCONC'"); await db.query("DELETE FROM date_overrides WHERE motif='__TESTCONC__'"); };
  await clean();
  const A = await adminClient(), A2 = await adminClient(); // deux admins = deux sessions séparées

  console.log('Deux admins acceptent au même instant des rendez-vous qui se chevauchent (même responsable)');
  let doubles = 0, both = 0;
  for (let k = 0; k < 20; k++) {
    const date = `2027-10-${String(1 + (k % 28)).padStart(2, '0')}`;
    const ids = [];
    for (const i of [1, 2]) {
      const [r] = await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,status) VALUES (?,'TESTCONC','X',?,?,'pending')", [date, tel(k * 10 + i), `c${k}-${i}@example.invalid`]);
      ids.push(r.insertId);
    }
    const rr = await Promise.all([
      A.call('PATCH', `/admin/bookings/${ids[0]}`, { status: 'accepted', heure_debut: '10:00', duree: 60 }),
      A2.call('PATCH', `/admin/bookings/${ids[1]}`, { status: 'accepted', heure_debut: '10:30', duree: 60 }),
    ]);
    if (rr.every((x) => x.s === 200)) both++;
  }
  const [[{ n }]] = await db.query(`SELECT COUNT(*) n FROM bookings a JOIN bookings b ON a.date=b.date AND a.id<b.id AND a.responsable_id<=>b.responsable_id
    WHERE a.nom='TESTCONC' AND b.nom='TESTCONC' AND a.status='accepted' AND b.status='accepted'
    AND a.heure_debut < ADDTIME(b.heure_debut,SEC_TO_TIME(b.duree*60)) AND b.heure_debut < ADDTIME(a.heure_debut,SEC_TO_TIME(a.duree*60))`);
  doubles = n;
  ok(doubles === 0 && both === 0, `20 essais → chevauchements en base : ${doubles}, essais où les deux sont acceptés : ${both} (attendu 0 et 0)`);
  await clean();

  console.log('100 personnes demandent le même jour au même instant (maximum 3)');
  const D = '2027-11-03';
  await db.query("INSERT INTO date_overrides (date_debut,date_fin,max_par_jour,motif) VALUES (?,?,3,'__TESTCONC__')", [D, D]);
  const res = await Promise.all(Array.from({ length: 100 }, (_, i) => call('POST', '/bookings', { civilite: 'Mme', date: D, nom: 'TESTCONC', prenom: 'P' + i, tel: tel(1000 + i), email: `p${i}@example.invalid` })));
  const [[{ m }]] = await db.query("SELECT COUNT(*) m FROM bookings WHERE date=? AND nom='TESTCONC' AND status IN ('pending','accepted')", [D]);
  const codes = res.reduce((o, r) => ((o[r.s] = (o[r.s] || 0) + 1), o), {});
  ok(m === 3 && codes[201] === 3, `places prises : ${m} (attendu 3) — réponses ${JSON.stringify(codes)}`);
  ok(res.filter((r) => r.s === 409).every((r) => /complète/i.test(r.j.error)), 'les 97 autres reçoivent « Journée complète »');
  ok(!codes[500], 'aucune erreur serveur');

  console.log('Même personne depuis 5 appareils en même temps, sur 5 jours différents');
  const days = ['2027-11-08', '2027-11-09', '2027-11-10', '2027-11-11', '2027-11-12'];
  const same = await Promise.all(days.map((d) => call('POST', '/bookings', { civilite: 'Mme', date: d, nom: 'TESTCONC', prenom: 'Meme', tel: tel(5000), email: 'meme@example.invalid' })));
  const [[{ k }]] = await db.query("SELECT COUNT(*) k FROM bookings WHERE email='meme@example.invalid' AND status IN ('pending','accepted')");
  ok(k === 1, `demandes enregistrées : ${k} (attendu 1) — ${same.map((r) => r.s).join(',')}`);

  console.log('Double clic (deux envois identiques au même instant)');
  const dbl = await Promise.all([0, 1].map(() => call('POST', '/bookings', { civilite: 'Mme', date: '2027-11-15', nom: 'TESTCONC', prenom: 'Dbl', tel: tel(6000), email: 'dbl@example.invalid' })));
  const [[{ d }]] = await db.query("SELECT COUNT(*) d FROM bookings WHERE email='dbl@example.invalid'");
  ok(d === 1, `rendez-vous créés : ${d} (attendu 1) — ${dbl.map((r) => r.s).join(',')}`);

  await clean(); await db.end();
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0)); // attend l'écriture de la sortie (pipe)
})().catch((e) => { console.error(e); process.exit(1); });
