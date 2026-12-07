// Déconnexion admin après 30 min d'inactivité. Lancer : ADMIN_CODE_TEST=xxxx node tests/idle.test.js (API et base LOCALES)
// On « vieillit » la dernière activité de la session en base au lieu d'attendre 30 minutes.
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { adminClient } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const jtiOf = (c) => JSON.parse(Buffer.from(decodeURIComponent(c.jar.rdv_admin).split('.')[1], 'base64url')).jti;
const ACT = { 'X-Admin-Activity': '1' };

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const age = (jti, min) => db.query('UPDATE admin_sessions SET last_active = NOW() - INTERVAL ? MINUTE WHERE jti = ?', [min, jti]);
  const idleMin = async (jti) => (await db.query('SELECT TIMESTAMPDIFF(SECOND, last_active, NOW()) s FROM admin_sessions WHERE jti = ?', [jti]))[0][0].s / 60;

  console.log('Session active');
  const A = await adminClient(); const ja = jtiOf(A);
  ok((await A.call('GET', '/admin/bookings')).s === 200, 'juste après la connexion → accès OK');

  console.log('Les actualisations automatiques ne prolongent pas la session');
  await age(ja, 29);
  ok((await A.call('GET', '/admin/bookings')).s === 200, 'inactif 29 min → encore connecté');
  ok((await idleMin(ja)) >= 28.9, 'une lecture sans action réelle ne remet pas le compteur à zéro');

  console.log('Une action réelle prolonge la session');
  ok((await A.call('GET', '/admin/session', null, ACT)).s === 200, 'signal d’activité accepté');
  ok((await idleMin(ja)) < 1, 'compteur d’inactivité remis à zéro');
  await age(ja, 29);
  await A.call('PUT', '/admin/settings', { version: -1 }); // une modification (même refusée) est une action réelle
  ok((await idleMin(ja)) < 1, 'une modification remet aussi le compteur à zéro');

  console.log('Plus de 30 min sans action → déconnecté');
  await age(ja, 31);
  const r = await A.call('GET', '/admin/bookings');
  ok(r.s === 401 && r.j.code === 'IDLE' && /30 minutes d'inactivité/.test(r.j.error), `refusé (${r.s}) : ${r.j.error}`);
  const [[row]] = await db.query('SELECT revoked FROM admin_sessions WHERE jti = ?', [ja]);
  ok(row.revoked === 1, 'session révoquée en base');
  ok((await A.call('GET', '/admin/session', null, ACT)).s === 401, 'une action après coup ne la ressuscite pas');

  console.log('Les autres sessions ne sont pas touchées');
  const B = await adminClient(), C = await adminClient();
  await age(jtiOf(B), 31);
  ok((await B.call('GET', '/admin/stats')).s === 401, 'session B inactive → déconnectée');
  ok((await C.call('GET', '/admin/stats')).s === 200, 'session C active → toujours connectée');

  await db.end();
  console.log(`\n${pass} réussis, ${fail} échoués`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0));
})().catch((e) => { console.error(e); process.exit(1); });
