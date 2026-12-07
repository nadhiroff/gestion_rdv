// Responsable par défaut : nom et prénom séparés, choix par l'étoile de la liste, synchronisation avec Réglages (dans les deux sens).
// Lancer : ADMIN_CODE_TEST=xxxx node tests/responsable-defaut.test.js (API et base LOCALES)
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { adminClient } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  const [[set0]] = await db.query('SELECT responsable_id, responsable_nom, responsable_email FROM settings WHERE id = 1');
  const settings = async () => (await A.call('GET', '/admin/settings')).j;
  const list = async () => (await A.call('GET', '/admin/responsables')).j;
  try {
    console.log('Nom et prénom séparés');
    const add = await A.call('POST', '/admin/responsables', { civilite: 'Mme', prenom: 'Aminata', nom: 'TESTDEF Koné', email: 'def-a@example.invalid' });
    const idA = add.j.id;
    let la = (await list()).find((r) => r.id === idA);
    ok(add.s === 201 && la.prenom === 'Aminata' && la.nom === 'TESTDEF Koné' && la.label === 'Mme Aminata TESTDEF Koné', `fiche enregistrée : « ${la && la.label} »`);
    const idB = (await A.call('POST', '/admin/responsables', { civilite: 'M', prenom: 'Moussa', nom: 'TESTDEF Traoré', email: 'def-b@example.invalid' })).j.id;

    console.log('Étoile : choisir le responsable par défaut depuis la liste');
    ok((await A.call('POST', `/admin/responsables/${idA}/default`)).s === 200, 'Aminata choisie par défaut');
    let st = await settings();
    ok(st.responsable_id === idA && st.general.prenom === 'Aminata' && st.responsable_nom === 'Aminata TESTDEF Koné' && st.responsable_email === 'def-a@example.invalid',
      `Réglages mis à jour : ${st.responsable_nom} <${st.responsable_email}>`);
    let l = await list();
    ok(l.filter((r) => r.general).length === 1 && l.find((r) => r.id === idA).general, 'une seule étoile, sur Aminata');

    console.log('Modifier le responsable par défaut dans la liste → Réglages suivent');
    la = l.find((r) => r.id === idA);
    ok((await A.call('PUT', `/admin/responsables/${idA}`, { civilite: 'Mme', prenom: 'Aminata', nom: 'TESTDEF Koné-Diallo', email: 'def-a2@example.invalid', actif: true, version: la.version })).s === 200, 'fiche modifiée');
    st = await settings();
    ok(st.responsable_nom === 'Aminata TESTDEF Koné-Diallo' && st.responsable_email === 'def-a2@example.invalid', `Réglages : ${st.responsable_nom} <${st.responsable_email}>`);
    la = (await list()).find((r) => r.id === idA);
    const des = await A.call('PUT', `/admin/responsables/${idA}`, { nom: la.nom, email: la.email, actif: false, version: la.version });
    ok(des.s === 409, `désactiver le responsable par défaut → refusé (${des.j.error})`);
    ok((await A.call('DELETE', `/admin/responsables/${idA}`)).s === 409, 'supprimer le responsable par défaut → refusé');

    console.log('Modifier dans Réglages → la fiche de la liste suit');
    st = await settings();
    const put = await A.call('PUT', '/admin/settings', { ...st, general: { id: idA, civilite: 'Mme', prenom: 'Awa', nom: 'TESTDEF Koné', email: 'def-a3@example.invalid' } });
    la = (await list()).find((r) => r.id === idA);
    ok(put.s === 200 && la.prenom === 'Awa' && la.email === 'def-a3@example.invalid', `fiche : ${la.label} <${la.email}>`);

    console.log('Changer de responsable par défaut dans Réglages (liste déroulante)');
    st = await settings();
    ok((await A.call('PUT', '/admin/settings', { ...st, general: { id: idB, civilite: 'M', prenom: 'Moussa', nom: 'TESTDEF Traoré', email: 'def-b@example.invalid' } })).s === 200, 'Moussa choisi dans Réglages');
    l = await list();
    ok(l.find((r) => r.id === idB).general && !l.find((r) => r.id === idA).general, 'l’étoile passe sur Moussa dans la liste');
    ok((await A.call('DELETE', `/admin/responsables/${idA}`)).s === 200, 'Aminata n’est plus par défaut → suppression possible');

    console.log('Nouveau responsable créé depuis Réglages');
    st = await settings();
    const sansCiv = await A.call('PUT', '/admin/settings', { ...st, general: { id: null, prenom: 'Kofi', nom: 'TESTDEF Mensah', email: 'def-c@example.invalid' } });
    ok(sansCiv.s === 400, 'sans civilité → 400');
    const cr = await A.call('PUT', '/admin/settings', { ...st, general: { id: null, civilite: 'M', prenom: 'Kofi', nom: 'TESTDEF Mensah', email: 'def-c@example.invalid' } });
    const kofi = (await list()).find((r) => r.email === 'def-c@example.invalid');
    ok(cr.s === 200 && kofi && kofi.general && kofi.label === 'M. Kofi TESTDEF Mensah', `créé et par défaut : ${kofi && kofi.label}`);

    st = await settings();
    const dup = await A.call('PUT', '/admin/settings', { ...st, general: { id: idB, civilite: 'M', prenom: 'Moussa', nom: 'TESTDEF Traoré', email: 'def-c@example.invalid' } });
    ok(dup.s === 409 && (await settings()).responsable_email === 'def-c@example.invalid', `email déjà utilisé par un autre responsable → 409, rien modifié (${dup.j.error})`);

    console.log('Version périmée');
    ok((await A.call('PUT', '/admin/settings', { ...st, version: st.version - 1, general: { id: idB, civilite: 'M', prenom: 'X', nom: 'TESTDEF Y', email: '' } })).s === 409, 'deux admins : version périmée → 409, rien modifié');
    ok((await list()).find((r) => r.id === idB).prenom === 'Moussa', 'fiche de Moussa inchangée');
  } finally {
    await db.query('UPDATE settings SET responsable_id = ?, responsable_nom = ?, responsable_email = ? WHERE id = 1', [set0.responsable_id, set0.responsable_nom, set0.responsable_email]);
    await db.query("DELETE FROM responsables WHERE nom LIKE 'TESTDEF%'");
    await db.end();
  }
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées, réglages restaurés`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0));
})().catch((e) => { console.error(e); process.exit(1); });
