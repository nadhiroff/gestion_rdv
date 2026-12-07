// Suppression d'un responsable. Lancer : ADMIN_CODE_TEST=xxxx node tests/responsables-delete.test.js (API et base LOCALES)
// Variables facultatives : API (défaut http://localhost:4000), DB_NAME (base utilisée par cette API).
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { call, adminClient } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const iso = (d) => d.toISOString().slice(0, 10);
const plus = (n) => iso(new Date(Date.now() + n * 864e5));

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const clean = async () => {
    await db.query("DELETE FROM bookings WHERE nom='TESTDELRESP'");
    await db.query("DELETE FROM date_overrides WHERE motif='__TESTDELRESP__'");
    await db.query("DELETE FROM responsables WHERE nom LIKE 'TESTDELRESP%'");
  };
  await clean();
  const A = await adminClient();
  const add = async (nom, email) => (await A.call('POST', '/admin/responsables', { civilite: 'M', nom, email })).j.id;
  const exists = async (id) => (await db.query('SELECT id FROM responsables WHERE id = ?', [id]))[0].length === 1;

  console.log('Sans connexion admin');
  const r0 = await add('TESTDELRESP Libre', 'tdr-libre@example.invalid');
  ok((await call('DELETE', `/admin/responsables/${r0}`)).s === 401, 'visiteur → 401, rien supprimé');
  ok(await exists(r0), 'le responsable existe toujours');

  console.log('Responsable sans rendez-vous à venir');
  const d1 = await A.call('DELETE', `/admin/responsables/${r0}`);
  ok(d1.s === 200 && !(await exists(r0)), `supprimé (${d1.s})`);
  const d1b = await A.call('DELETE', `/admin/responsables/${r0}`);
  ok(d1b.s === 404, `deuxième suppression → 404 (${d1b.s})`);
  ok((await A.call('DELETE', '/admin/responsables/abc')).s === 404, 'identifiant invalide → 404');

  console.log('Responsable avec un rendez-vous à venir');
  const r1 = await add('TESTDELRESP Occupé', 'tdr-occupe@example.invalid');
  await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,status,heure_debut,duree,responsable_id) VALUES (?,'TESTDELRESP','A','+229 01 30000001','tdr1@example.invalid','accepted','10:00',30,?)", [plus(5), r1]);
  const d2 = await A.call('DELETE', `/admin/responsables/${r1}`);
  ok(d2.s === 409 && /1 rendez-vous à venir/.test(d2.j.error), `refusé (${d2.s}) : ${d2.j.error}`);
  ok(await exists(r1), 'le responsable et son rendez-vous sont conservés');

  console.log('Historique passé conservé sans responsable');
  const r2 = await add('TESTDELRESP Passé', 'tdr-passe@example.invalid');
  const [b] = await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,status,heure_debut,duree,responsable_id) VALUES (?,'TESTDELRESP','B','+229 01 30000002','tdr2@example.invalid','accepted','09:00',30,?)", [plus(-10), r2]);
  await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,status,responsable_id) VALUES (?,'TESTDELRESP','C','+229 01 30000003','tdr3@example.invalid','rejected',?)", [plus(3), r2]);
  const d3 = await A.call('DELETE', `/admin/responsables/${r2}`);
  ok(d3.s === 200 && !(await exists(r2)), `supprimé malgré l'historique (${d3.s})`);
  const [[kept]] = await db.query('SELECT COUNT(*) n, SUM(responsable_id IS NULL) z FROM bookings WHERE nom=? AND prenom IN ("B","C")', ['TESTDELRESP']);
  ok(Number(kept.n) === 2 && Number(kept.z) === 2, `rendez-vous passés/refusés gardés (${kept.n}), sans responsable (${kept.z})`);

  console.log('Responsable général des Réglages');
  const [[s]] = await db.query('SELECT responsable_nom, responsable_email FROM settings WHERE id=1');
  if (s.responsable_email || s.responsable_nom) {
    const [[g]] = await db.query('SELECT id FROM responsables WHERE (? <> "" AND LOWER(email)=LOWER(?)) OR (? = "" AND nom=?) LIMIT 1', [s.responsable_email || '', s.responsable_email || '', s.responsable_email || '', s.responsable_nom || '']);
    if (g) {
      const d4 = await A.call('DELETE', `/admin/responsables/${g.id}`);
      ok(d4.s === 409 && /Réglages/.test(d4.j.error) && (await exists(g.id)), `refusé (${d4.s}) : ${d4.j.error}`);
    }
  }

  console.log('Responsable d’une règle spéciale à venir');
  const r3 = await add('TESTDELRESP Règle', 'tdr-regle@example.invalid');
  await db.query("INSERT INTO date_overrides (date_debut,date_fin,responsable_nom,responsable_email,motif) VALUES (?,?,'TESTDELRESP Règle','tdr-regle@example.invalid','__TESTDELRESP__')", [plus(20), plus(22)]);
  const d5 = await A.call('DELETE', `/admin/responsables/${r3}`);
  ok(d5.s === 409 && /règle spéciale/.test(d5.j.error) && (await exists(r3)), `refusé (${d5.s})`);
  await db.query("DELETE FROM date_overrides WHERE motif='__TESTDELRESP__'");
  ok((await A.call('DELETE', `/admin/responsables/${r3}`)).s === 200, 'règle supprimée → la suppression passe');

  await clean(); await db.end();
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0));
})().catch((e) => { console.error(e); process.exit(1); });
