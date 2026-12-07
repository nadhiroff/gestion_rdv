// Civilité (Monsieur / Madame), responsable général non supprimable, journée terminée, réglages de créneaux indépendants.
// Lancer : ADMIN_CODE_TEST=xxxx MAILS=chemin/mails.json node tests/civilite.test.js
// (API et base LOCALES ; MAILS = fichier du faux serveur SMTP tests/smtp-sink.js, facultatif)
const fs = require('fs');
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { call, adminClient } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const D = (n) => { const d = new Date(Date.UTC(2028, 2, 1 + n)); return d.toISOString().slice(0, 10); }; // mars 2028
const decodeQP = (s) => s.replace(/=\r?\n/g, '').replace(/((?:=[0-9A-F]{2})+)/g, (m) => Buffer.from(m.replace(/=/g, ''), 'hex').toString('utf8'));
const mailsTo = async (email) => {
  if (!process.env.MAILS) return null;
  await sleep(2500);
  return JSON.parse(fs.readFileSync(process.env.MAILS, 'utf8')).filter((m) => m.to.some((t) => t.includes(email))).map((m) => decodeQP(m.raw));
};

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  const slot0 = (await A.call('GET', '/admin/slot-settings')).j;
  const [[set0]] = await db.query('SELECT jours_fermes FROM settings WHERE id = 1');
  const [resp0] = await db.query('SELECT id, actif FROM responsables');
  let ver = slot0.version;
  const setSlots = async (o) => {
    const r = await A.call('PUT', '/admin/slot-settings', { ...slot0, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '12:00', pause_debut: '', pause_fin: '', ...o, version: ver });
    if (r.s === 200) ver++;
    return r;
  };
  const clean = async () => {
    await db.query("DELETE FROM bookings WHERE nom LIKE 'TESTCIV%'");
    await db.query("DELETE FROM responsables WHERE nom LIKE 'TESTCIV%'");
  };
  await clean();
  await db.query("UPDATE settings SET jours_fermes = '' WHERE id = 1");
  const base = (n, extra = {}) => ({ date: D(n), nom: 'TESTCIV', prenom: 'Awa', tel: '+229 01 7700' + String(1000 + n), email: `civ${n}@example.invalid`, ...extra });

  try {
    console.log('Civilité du client');
    await setSlots({ sep_active: false, client_choisit_heure: false, client_choisit_responsable: false });
    const sans = await call('POST', '/bookings', base(1));
    ok(sans.s === 400 && /Monsieur ou Madame/.test(sans.j.error), `sans civilité → 400 (${sans.j.error})`);
    ok((await call('POST', '/bookings', base(1, { civilite: 'Dr' }))).s === 400, 'civilité inconnue → 400');
    const avec = await call('POST', '/bookings', base(1, { civilite: 'Mme' }));
    const [[b1]] = await db.query('SELECT civilite FROM bookings WHERE id = ?', [avec.j.id || 0]);
    ok(avec.s === 201 && b1 && b1.civilite === 'Mme', `Madame enregistrée (${avec.s}, ${b1 && b1.civilite})`);
    const m1 = await mailsTo('civ1@example.invalid');
    if (m1) ok(m1.some((m) => /Bonjour Madame TESTCIV/.test(m)), 'email au client : « Bonjour Madame TESTCIV »');

    console.log('Civilité des responsables');
    ok((await A.call('POST', '/admin/responsables', { nom: 'TESTCIV Koné', email: 'civ-r0@example.invalid' })).s === 400, 'nouveau responsable sans civilité → 400');
    const rA = (await A.call('POST', '/admin/responsables', { civilite: 'Mme', nom: 'TESTCIV Koné', email: 'civ-ra@example.invalid' })).j.id;
    const rB = (await A.call('POST', '/admin/responsables', { civilite: 'M', nom: 'TESTCIV Diallo', email: 'civ-rb@example.invalid' })).j.id;
    let list = (await A.call('GET', '/admin/responsables')).j;
    ok(list.find((r) => r.id === rA).civilite === 'Mme' && list.find((r) => r.id === rB).civilite === 'M', 'civilités enregistrées (Mme Koné, M. Diallo)');
    const gen = list.filter((r) => r.general);
    ok(gen.length === 1 && !list.find((r) => r.id === rA).general, `un seul responsable marqué « général » (${gen.map((r) => r.nom).join(', ')}) → poubelle grisée`);
    const ra = list.find((r) => r.id === rA);
    ok((await A.call('PUT', `/admin/responsables/${rA}`, { nom: ra.nom, email: ra.email, actif: true, version: ra.version })).s === 200, 'activer/désactiver sans civilité dans la requête → accepté');
    const [[keep]] = await db.query('SELECT civilite FROM responsables WHERE id = ?', [rA]);
    ok(keep.civilite === 'Mme', 'la civilité existante est conservée');

    console.log('Civilité du responsable général dans « Responsable & capacité »');
    const st0 = (await A.call('GET', '/admin/settings')).j;
    ok(st0.general && st0.general.id, `les réglages renvoient la fiche du responsable par défaut (civilité « ${st0.general && st0.general.civilite} »)`);
    const gen0 = gen[0];
    const autre = st0.general.civilite === 'Mme' ? 'M' : 'Mme';
    const put = await A.call('PUT', '/admin/settings', { ...st0, general: { ...st0.general, civilite: autre } });
    const [[gc]] = await db.query('SELECT civilite FROM responsables WHERE id = ?', [gen0.id]);
    ok(put.s === 200 && gc.civilite === autre, `enregistrée sur la fiche du responsable par défaut (${gc.civilite})`);
    ok((await A.call('GET', '/admin/settings')).j.general.civilite === autre, 'relue dans les réglages');
    await db.query('UPDATE responsables SET civilite = ? WHERE id = ?', [gen0.civilite || null, gen0.id]); // remise à l'état d'origine

    console.log('Réglages indépendants : le client choisit son heure SANS séparation automatique');
    await db.query('UPDATE responsables SET actif = 0 WHERE nom NOT LIKE "TESTCIV%"');
    const s1 = await setSlots({ sep_active: false, client_choisit_heure: true, client_choisit_responsable: false });
    ok(s1.s === 200, `réglage accepté (${s1.s} ${s1.j.error || ''})`);
    const sl = (await call('GET', `/public/slots?date=${D(2)}`)).j;
    ok(sl.mode.heure === true && sl.slots.length > 0, `créneaux proposés au client (${sl.slots.length})`);
    const bh = await call('POST', '/bookings', base(2, { civilite: 'M', heure: sl.slots[0].heure }));
    ok(bh.s === 201 && bh.j.heure === sl.slots[0].heure, `réservation à ${sl.slots[0].heure} → ${bh.s}`);

    console.log('Réglages indépendants : le client choisit son responsable SANS choisir d’heure');
    ok((await setSlots({ sep_active: false, client_choisit_heure: false, client_choisit_responsable: true })).s === 200, 'réglage accepté');
    const sr = (await call('GET', `/public/slots?date=${D(3)}`)).j;
    ok(sr.mode.heure === false && sr.mode.responsable === true && sr.responsables.some((r) => r.nom === 'Mme TESTCIV Koné'), `liste des responsables du jour, avec civilité (${sr.responsables.map((r) => r.nom).join(', ')})`);
    const br = await call('POST', '/bookings', base(3, { civilite: 'M', responsable_id: rB }));
    const [[b3]] = await db.query('SELECT responsable_id, heure_debut FROM bookings WHERE id = ?', [br.j.id || 0]);
    ok(br.s === 201 && b3.responsable_id === rB && b3.heure_debut === null, `rendez-vous sans heure attribué à M. Diallo (${br.s})`);
    ok(br.j.responsable === 'M. TESTCIV Diallo', `réponse : « ${br.j.responsable} »`);
    const m3 = await mailsTo('civ-rb@example.invalid');
    if (m3) ok(m3.some((m) => /Bonjour Monsieur TESTCIV Diallo/.test(m) && /M\. Awa TESTCIV/.test(m)), 'email au responsable : « Bonjour Monsieur … » et client « M. Awa TESTCIV »');
    const bad = await call('POST', '/bookings', base(4, { civilite: 'M', responsable_id: 999999 }));
    ok(bad.s === 409, `responsable qui ne reçoit pas ce jour-là → 409 (${bad.j.error})`);

    console.log('Journée terminée (aujourd’hui, heure du dernier créneau passée)');
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Porto-Novo', year: 'numeric', month: '2-digit', day: '2-digit' });
    const today = fmt.format(new Date());
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Porto-Novo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    if (hm >= '00:40') {
      await setSlots({ sep_active: true, client_choisit_heure: true, client_choisit_responsable: false, heure_ouverture: '00:00', heure_fermeture: '00:30' });
      const [y, m] = today.split('-').map(Number);
      const month = (await call('GET', `/public/month?year=${y}&month=${m - 1}`)).j;
      const cell = month.days.find((d) => d.date === today);
      ok(cell && cell.status === 'termine', `aujourd’hui → « ${cell && cell.status} » (ni complet ni fermé)`);
      const late = await call('POST', '/bookings', { ...base(5, { civilite: 'Mme', heure: '00:00' }), date: today });
      ok(late.s === 409 && late.j.code === 'JOUR_TERMINE', `réservation aujourd’hui → ${late.s} : ${late.j.error}`);
      await setSlots({ sep_active: false, client_choisit_heure: false, client_choisit_responsable: false, heure_ouverture: '00:00', heure_fermeture: '00:30' });
      const cell2 = (await call('GET', `/public/month?year=${y}&month=${m - 1}`)).j.days.find((d) => d.date === today);
      ok(cell2.status !== 'termine', `sans horaires (aucun réglage actif) → « ${cell2.status} » (les horaires ne comptent pas)`);
    } else console.log('  (test de la journée terminée ignoré entre 00:00 et 00:40)');
  } finally {
    await clean();
    for (const r of resp0) await db.query('UPDATE responsables SET actif = ? WHERE id = ?', [r.actif, r.id]);
    await db.query('UPDATE settings SET jours_fermes = ? WHERE id = 1', [set0.jours_fermes]);
    const cur = (await A.call('GET', '/admin/slot-settings')).j;
    await A.call('PUT', '/admin/slot-settings', { ...slot0, version: cur.version });
    await db.end();
  }
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées, réglages restaurés`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0));
})().catch((e) => { console.error(e); process.exit(1); });
