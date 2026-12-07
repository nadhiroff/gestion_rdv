// Phase 2 + 4 + 5 : créneaux, responsables, écart, concurrence, versions, temps réel.
// Lancer : ADMIN_CODE_TEST=xxxx node tests/planning.test.js (API et base LOCALES).
// Les réglages et l'état des responsables d'origine sont restaurés à la fin ; les données « TESTPLAN » supprimées.
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { io } = require(R + 'node_modules/socket.io-client');
const { dbConfig } = require(R + 'db-config');
const { call, adminClient, BASE } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let telSeq = 30000000;
const person = (p) => ({ nom: 'TESTPLAN', prenom: p, tel: '+229 01 ' + (telSeq++), email: `${p.toLowerCase()}.${telSeq}@example.invalid` });
const D = (n) => `2028-03-${String(n).padStart(2, '0')}`; // mars 2028 : aucun jour fermé par défaut sauf dimanche (5, 12, 19, 26)

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  // ---------- sauvegarde ----------
  const slot0 = (await A.call('GET', '/admin/slot-settings')).j;
  const [resp0] = await db.query('SELECT id, actif FROM responsables');
  const set0 = (await A.call('GET', '/admin/settings')).j;
  const clean = async () => {
    await db.query("DELETE FROM bookings WHERE nom='TESTPLAN'");
    await db.query("DELETE FROM date_overrides WHERE motif='__TESTPLAN__'");
    await db.query("DELETE FROM blocked_dates WHERE motif='__TESTPLAN__'");
  };
  await clean();
  await db.query("DELETE FROM responsables WHERE nom LIKE 'TESTPLAN-%'");
  let slotVersion = slot0.version;
  const setSlots = async (o) => {
    const r = await A.call('PUT', '/admin/slot-settings', { ...slot0, sep_active: true, client_choisit_heure: true, client_choisit_responsable: false, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '12:00', pause_debut: '', pause_fin: '', ...o, version: slotVersion });
    if (r.s === 200) slotVersion++;
    return r;
  };
  // Responsables de test : on désactive les autres le temps du test
  await db.query('UPDATE responsables SET actif = FALSE');
  const mk = async (n) => (await A.call('POST', '/admin/responsables', { civilite: 'M', nom: 'TESTPLAN-' + n, email: `resp-${n.toLowerCase()}@example.invalid` })).j.id;
  const RA = await mk('A'), RB = await mk('B'), RC = await mk('C');
  const setActive = async (ids) => db.query('UPDATE responsables SET actif = (id IN (?)) WHERE nom LIKE "TESTPLAN-%"', [ids]);
  await setActive([RA]);
  const book = (date, heure, extra = {}) => call('POST', '/bookings', { civilite: 'Mme', date, heure, ...person('P'), ...extra });
  const slotsOf = async (date) => (await call('GET', `/public/slots?date=${date}`)).j;

  try {
    console.log('Réglages des créneaux (validation, version)');
    ok((await setSlots({ heure_fermeture: '07:00' })).s === 400, 'fermeture avant ouverture → 400');
    ok((await setSlots({})).s === 200, 'séparation + choix de l’heure activés (durée 30, écart 0, 8h–12h)');
    ok((await A.call('PUT', '/admin/slot-settings', { ...slot0, sep_active: true, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '12:00', version: slotVersion - 1 })).s === 409, 'deux admins : version périmée → 409 (pas d’écrasement)');

    console.log('Créneaux visibles par les visiteurs');
    let sl = await slotsOf(D(6));
    ok(sl.mode.heure === true && sl.slots.length === 8 && sl.slots[0].heure === '08:00' && sl.slots[7].heure === '11:30', `8 créneaux de 08:00 à 11:30 (${sl.slots.length})`);
    ok(sl.slots.every((x) => !('responsables' in x)), 'noms des responsables non exposés (le client ne choisit pas)');
    ok((await slotsOf(D(5))).slots.length === 0, 'dimanche fermé → aucun créneau');
    ok((await book(D(6), null)).s === 400, 'réservation sans heure alors que l’heure est obligatoire → 400');
    ok((await book(D(6), '08:10')).s === 409, 'heure hors grille (08:10) → 409');

    console.log('Un responsable : une seule personne par créneau');
    let r1 = await book(D(6), '09:00');
    ok(r1.s === 201 && r1.j.heure === '09:00' && r1.j.responsable === 'M. TESTPLAN-A', 'réservation 09:00 → attribuée à A');
    const r2 = await book(D(6), '09:00');
    ok(r2.s === 409 && r2.j.code === 'CRENEAU_PRIS' && /vient d'être réservé/.test(r2.j.error) && Array.isArray(r2.j.slots) && !r2.j.slots.some((x) => x.heure === '09:00'), '2e personne sur 09:00 → « Ce créneau vient d’être réservé » + créneaux encore libres');
    ok(!(await slotsOf(D(6))).slots.some((x) => x.heure === '09:00'), '09:00 n’est plus proposé');

    console.log('Concurrence sur un même créneau (N personnes à la même seconde, K responsables)');
    let jour = 7;
    for (const [N, K] of [[2, 1], [10, 1], [50, 1], [100, 1], [10, 2], [50, 2], [100, 3]]) {
      const ids = [RA, RB, RC].slice(0, K);
      await setActive(ids);
      await db.query('UPDATE settings SET max_par_jour = 1000');
      const date = D(jour === 12 ? ++jour : jour); jour++;
      const rs = await Promise.all(Array.from({ length: N }, () => book(date, '10:00')));
      const okN = rs.filter((x) => x.s === 201).length;
      const [rows] = await db.query("SELECT responsable_id, COUNT(*) n FROM bookings WHERE date=? AND heure_debut='10:00:00' AND status IN ('pending','accepted') AND nom='TESTPLAN' GROUP BY responsable_id", [date]);
      const dup = rows.some((x) => x.n > 1);
      ok(okN === Math.min(N, K) && !dup && rs.every((x) => x.s === 201 || (x.s === 409 && x.j.code === 'CRENEAU_PRIS')), `${N} personnes, ${K} responsable(s) libre(s) → ${okN} réussite(s) (attendu ${Math.min(N, K)}), doublons : ${dup ? 'OUI' : 0}, autres : « créneau pris »`);
    }
    await db.query('UPDATE settings SET max_par_jour = ?', [set0.max_par_jour]);

    console.log('Maximum par jour avec créneaux (3e et 4e rendez-vous envoyés en même temps, max 3)');
    await setActive([RA, RB]);
    await db.query("INSERT INTO date_overrides (date_debut,date_fin,max_par_jour,motif) VALUES (?,?,3,'__TESTPLAN__')", [D(20), D(20)]);
    await book(D(20), '08:00'); await book(D(20), '08:30');
    const two = await Promise.all([book(D(20), '09:00'), book(D(20), '09:30')]);
    const [[{ c3 }]] = await db.query("SELECT COUNT(*) c3 FROM bookings WHERE date=? AND status IN ('pending','accepted') AND nom='TESTPLAN'", [D(20)]);
    ok(c3 === 3 && two.filter((x) => x.s === 201).length === 1, `rendez-vous du jour : ${c3} (attendu 3), une seule des deux demandes simultanées acceptée`);
    ok((await slotsOf(D(20))).slots.length === 0, 'maximum atteint → plus aucun créneau proposé');

    console.log('Écart entre rendez-vous (exemple : 10h30 réservé, écart 30 min)');
    await setActive([RA]);
    ok((await setSlots({ ecart_min: 30, heure_fermeture: '17:00', duree_rdv: 30 })).s === 200, 'écart passé à 30 min');
    sl = await slotsOf(D(21));
    ok(sl.slots.map((x) => x.heure).slice(0, 4).join(',') === '08:00,09:00,10:00,11:00', 'grille : 08:00, 09:00, 10:00, 11:00 (30 min + 30 min d’écart)');
    ok((await setSlots({ ecart_min: 30, heure_fermeture: '17:00', duree_rdv: 15 })).s === 200, 'durée 15 + écart 30 (grille toutes les 45 min)');
    // admin : 10:30 posé à la main, tentative 10:45
    const [x1] = await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,status) VALUES (?,'TESTPLAN','G1','+229 0177000001','g1@example.invalid','pending')", [D(21)]);
    const [x2] = await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,status) VALUES (?,'TESTPLAN','G2','+229 0177000002','g2@example.invalid','pending')", [D(21)]);
    ok((await A.call('PATCH', `/admin/bookings/${x1.insertId}`, { status: 'accepted', heure_debut: '10:30', duree: 30, responsable_id: RA })).s === 200, 'admin : 10:30–11:00 accepté');
    const g2 = await A.call('PATCH', `/admin/bookings/${x2.insertId}`, { status: 'accepted', heure_debut: '10:45', duree: 30, responsable_id: RA });
    ok(g2.s === 409 && /écart minimum est de 30/.test(g2.j.error), `admin : 10:45 refusé (« ${g2.j.error} »)`);
    const g3 = await A.call('PATCH', `/admin/bookings/${x2.insertId}`, { status: 'accepted', heure_debut: '11:30', duree: 30, responsable_id: RA });
    ok(g3.s === 200, 'admin : 11:30 (fin 11:00 + 30 min) accepté');
    ok((await A.call('PATCH', `/admin/bookings/${x2.insertId}`, { status: 'accepted', heure_debut: '07:00', duree: 30, responsable_id: RA })).s === 409, 'admin : 07:00 avant l’ouverture → refusé');

    console.log('Changement de réglages avec des rendez-vous existants (jamais modifiés)');
    const before = (await db.query("SELECT id, heure_debut, duree, status FROM bookings WHERE nom='TESTPLAN' ORDER BY id"))[0];
    const w60 = await setSlots({ ecart_min: 60, heure_fermeture: '17:00', duree_rdv: 30 });
    ok(w60.s === 200 && w60.j.warnings.length >= 1, `écart 30 → 60 : ${w60.j.warnings.length} avertissement(s) (ex. « ${(w60.j.warnings[0] || '').slice(0, 70)}… »)`);
    const w15 = await setSlots({ ecart_min: 15, heure_ouverture: '11:00', heure_fermeture: '17:00' });
    ok(w15.s === 200 && w15.j.warnings.some((x) => /heures d’ouverture/.test(x)), 'ouverture déplacée à 11:00 → rendez-vous du matin signalés « en dehors des heures »');
    const after = (await db.query("SELECT id, heure_debut, duree, status FROM bookings WHERE nom='TESTPLAN' ORDER BY id"))[0];
    ok(JSON.stringify(before) === JSON.stringify(after), 'aucun rendez-vous existant modifié ni perdu');
    const off = await setSlots({ sep_active: false, client_choisit_heure: false });
    ok(off.s === 200 && (await slotsOf(D(22))).mode.heure === false, 'séparation désactivée → retour au choix du jour seul');
    ok((await call('POST', '/bookings', { civilite: 'Mme', date: D(22), ...person('SansHeure') })).s === 201, 'demande sans heure de nouveau acceptée');

    console.log('Le client choisit son responsable');
    await setSlots({ client_choisit_responsable: true });
    await setActive([RA, RB]);
    sl = await slotsOf(D(23));
    ok(sl.slots[0].responsables.length === 2 && sl.slots[0].responsables.every((r) => r.id && r.nom && !('email' in r)), 'créneau 08:00 : 2 responsables proposés (nom seulement, jamais l’email)');
    const cb = await book(D(23), '08:00', { responsable_id: RB });
    ok(cb.s === 201 && cb.j.responsable === 'M. TESTPLAN-B', 'le client choisit B → attribué à B');
    ok((await book(D(23), '08:00', { responsable_id: RB })).s === 409, 'B déjà pris à 08:00 → 409');
    ok((await book(D(23), '08:00', { responsable_id: RA })).s === 201, 'A encore libre à 08:00 → 201');
    ok((await book(D(23), '08:30', { responsable_id: 999999 })).s === 409, 'responsable inexistant → refusé');

    console.log('Responsable dédié d’une règle spéciale');
    await setSlots({ client_choisit_responsable: false });
    await db.query("INSERT INTO date_overrides (date_debut,date_fin,responsable_nom,responsable_email,motif) VALUES (?,?,'TESTPLAN-C','resp-c@example.invalid','__TESTPLAN__')", [D(24), D(24)]);
    const rc = await book(D(24), '09:00');
    ok(rc.s === 201 && rc.j.responsable === 'M. TESTPLAN-C', 'jour avec responsable dédié C → attribué à C (même s’il n’est pas actif)');
    ok((await book(D(24), '09:00')).s === 409, 'un seul responsable ce jour-là → 2e personne sur 09:00 refusée');

    console.log('Fermeture / blocage pendant les réservations');
    const blk = await Promise.all([
      A.call('POST', '/admin/blocked-dates', { date_debut: D(27), motif: '__TESTPLAN__' }),
      ...Array.from({ length: 10 }, () => book(D(27), '10:00')),
    ]);
    const [[{ cb27 }]] = await db.query("SELECT COUNT(*) cb27 FROM bookings WHERE date=? AND nom='TESTPLAN' AND status IN ('pending','accepted')", [D(27)]);
    ok(cb27 <= 2 && blk.slice(1).every((x) => [201, 409].includes(x.s)), `blocage du jour pendant 10 réservations : ${cb27} réservation(s) avant le blocage, aucune erreur serveur`);
    ok((await book(D(27), '11:00')).s === 409, 'après le blocage → réservation refusée');

    console.log('Annulation pendant qu’un autre client prend le même créneau');
    await setActive([RA]);
    const c1 = await book(D(28), '10:00');
    const tk = (await db.query('SELECT cancel_token t FROM bookings WHERE id=?', [c1.j.id]))[0][0].t;
    const [ann, autre] = await Promise.all([call('POST', `/public/cancel/${tk}`), book(D(28), '10:00')]);
    const [[{ n28 }]] = await db.query("SELECT COUNT(*) n28 FROM bookings WHERE date=? AND heure_debut='10:00:00' AND status IN ('pending','accepted') AND nom='TESTPLAN'", [D(28)]);
    ok(ann.s === 200 && n28 <= 1 && [201, 409].includes(autre.s), `annulation + réservation simultanées → au plus 1 rendez-vous actif à 10:00 (${n28}), autre demande ${autre.s}`);

    console.log('Rétablir une demande dont le créneau a été repris');
    const t29 = await book(D(29), '09:00');
    await A.call('PATCH', `/admin/bookings/${t29.j.id}`, { status: 'rejected' });
    await book(D(29), '09:00');
    const rt = await A.call('POST', `/admin/bookings/${t29.j.id}/restore`, {});
    ok(rt.s === 200 && /repris/.test(rt.j.note || ''), `rétabli sans heure (« ${rt.j.note} »)`);

    console.log('Responsables : verrouillage optimiste et désactivation');
    const lst = (await A.call('GET', '/admin/responsables')).j.find((x) => x.id === RA);
    ok((await A.call('PUT', `/admin/responsables/${RA}`, { nom: 'TESTPLAN-A', email: 'resp-a@example.invalid', actif: true, version: lst.version })).s === 200, 'modification avec la bonne version → 200');
    ok((await A.call('PUT', `/admin/responsables/${RA}`, { nom: 'TESTPLAN-A2', email: 'resp-a@example.invalid', actif: true, version: lst.version })).s === 409, 'même modification avec l’ancienne version → 409');
    const des = await A.call('PUT', `/admin/responsables/${RA}`, { nom: 'TESTPLAN-A', email: 'resp-a@example.invalid', actif: false, version: lst.version + 1 });
    ok(des.s === 200 && /rendez-vous à venir/.test(des.j.warning || ''), 'désactivation avec rendez-vous à venir → avertissement');
    ok((await A.call('POST', '/admin/responsables', { civilite: 'M', nom: 'X', email: 'resp-b@example.invalid' })).s === 409, 'email déjà utilisé → 409');
    ok((await A.call('POST', '/admin/responsables', { civilite: 'M', nom: '', email: '' })).s === 400, 'nom vide → 400');

    console.log('Temps réel (Socket.IO) entre clients séparés');
    const visitor = io(BASE, { path: '/socket.io', transports: ['websocket'] });
    const adminSock = io(BASE, { path: '/socket.io', transports: ['websocket'], extraHeaders: { Cookie: Object.entries(A.jar).map(([k, v]) => `${k}=${v}`).join('; ') } });
    const got = { v: [], a: [] };
    visitor.on('changed', (m) => got.v.push(...m.what));
    adminSock.on('changed', (m) => got.a.push(...m.what));
    await wait(700);
    await setActive([RA, RB]);
    await book(D(30), '10:00');
    await wait(700);
    ok(got.v.includes('planning') && got.a.includes('bookings'), `réservation → visiteur reçoit « planning », admin reçoit « bookings » (${JSON.stringify(got)})`);
    ok(!got.v.includes('bookings'), 'le visiteur ne reçoit pas le canal admin');
    got.v.length = 0;
    await A.call('POST', '/admin/blocked-dates', { date_debut: D(31), motif: '__TESTPLAN__' });
    await wait(700);
    ok(got.v.includes('planning'), 'blocage d’une période → visiteur notifié immédiatement');
    const B2 = await adminClient();
    const sockB = io(BASE, { path: '/socket.io', transports: ['websocket'], extraHeaders: { Cookie: Object.entries(B2.jar).map(([k, v]) => `${k}=${v}`).join('; ') } });
    let revoked = false; sockB.on('session:revoked', () => { revoked = true; });
    await wait(600);
    const CODE = process.env.ADMIN_CODE_TEST, tmp = 'TmpPlan-' + Date.now();
    await A.call('POST', '/admin/change-code', { currentCode: CODE, newCode: tmp });
    await wait(500);
    ok(revoked, 'changement du code → l’autre admin connecté reçoit « session révoquée » immédiatement');
    await A.call('POST', '/admin/change-code', { currentCode: tmp, newCode: CODE });
    visitor.close(); adminSock.close(); sockB.close();
  } finally {
    // ---------- restauration ----------
    await clean();
    await db.query("DELETE FROM responsables WHERE nom LIKE 'TESTPLAN-%'");
    for (const r of resp0) await db.query('UPDATE responsables SET actif = ? WHERE id = ?', [r.actif, r.id]);
    await db.query('UPDATE settings SET max_par_jour = ?', [set0.max_par_jour]);
    const cur = (await A.call('GET', '/admin/slot-settings')).j;
    await A.call('PUT', '/admin/slot-settings', { ...slot0, version: cur.version });
    await db.end();
  }
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées, réglages restaurés`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0)); // attend l'écriture de la sortie (pipe)
})().catch((e) => { console.error(e); process.exit(1); });
