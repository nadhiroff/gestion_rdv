// Annulation par le client : délai (moins de X h), limite d'annulations, règles réglées par l'admin.
// Lancer : ADMIN_CODE_TEST=xxxx node tests/annulation.test.js (API et base LOCALES)
const crypto = require('crypto');
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { call, adminClient } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
// Date et heure au Bénin, dans « h » heures
const benin = (h) => {
  const d = new Date(Date.now() + h * 3600e3);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Porto-Novo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Porto-Novo', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return { day, hm };
};

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  const st0 = (await A.call('GET', '/admin/settings')).j;
  const setRules = async (r) => {
    const cur = (await A.call('GET', '/admin/settings')).j; delete cur.general;
    return A.call('PUT', '/admin/settings', { ...cur, ...r });
  };
  let seq = 0;
  // Rendez-vous de test avec lien d'annulation (email / téléphone propres à chaque « personne »)
  const mk = async (who, { h = null, hour = true, status = 'accepted', dayOverride = null } = {}) => {
    const t = crypto.randomBytes(32).toString('hex');
    const when = benin(h ?? 72);
    await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,civilite,status,cancel_token,heure_debut,duree) VALUES (?,?,?,?,?,'Mme',?,?,?,?)",
      [dayOverride || when.day, 'TESTANN', who + '-' + (++seq), '+229 0166' + String(100000 + who.length * 1000 + seq).slice(-6), `${who}@example.invalid`, status, t, hour ? when.hm : null, hour ? 30 : null]);
    return t;
  };
  // Un jour ouvert et libre d'ici 1 à 3 semaines (pas un jour fermé ni complet)
  const openDay = async () => {
    for (let k = 9; k < 40; k++) {
      const d = benin(24 * k).day, [y, mo] = d.split('-').map(Number);
      const cell = (await call('GET', `/public/month?year=${y}&month=${mo - 1}`)).j.days.find((x) => x.date === d);
      if (cell && cell.status === 'disponible') return d;
    }
    throw new Error('aucun jour libre trouvé');
  };
  const view = async (t) => (await call('GET', `/public/cancel/${t}`)).j;
  try {
    console.log('Délai réglé à 24 h (valeur d’origine)');
    ok((await setRules({ annul_delai_h: 24, annul_max: 2, annul_jours: 30 })).s === 200, 'règles enregistrées par l’admin');
    let v = await view(await mk('delai', { h: 25 }));
    ok(v.peutAnnuler === true, `rendez-vous dans 25 h → annulable (jusqu’au ${v.limite})`);
    v = await view(await mk('delai', { h: 23 }));
    ok(v.peutAnnuler === false && /moins de 24 h/.test(v.raison), `rendez-vous dans 23 h → refusé : « ${v.raison} »`);
    const t23 = await mk('delai2', { h: 23.5 });
    const p23 = await call('POST', `/public/cancel/${t23}`, {});
    ok(p23.s === 409, `tentative d’annulation à 23 h 30 → refusée (${p23.s})`);
    v = await view(await mk('delai3', { h: -1 }));
    ok(v.peutAnnuler === false && /déjà passé/.test(v.raison), `rendez-vous passé → « ${v.raison} »`);

    console.log('Demande sans heure : référence = début de journée (pas minuit)');
    const [[s]] = await db.query('SELECT heure_ouverture FROM settings WHERE id = 1');
    const ouv = String(s.heure_ouverture || '08:00').slice(0, 5);
    // jour J dans 2 jours : annulable si maintenant < (J à l'ouverture) - 24 h
    const j2 = benin(48).day;
    const lim = new Date(`${j2}T${ouv}:00+01:00`).getTime() - 24 * 3600e3;
    v = await view(await mk('sansheure', { status: 'pending', hour: false, dayOverride: j2 }));
    ok(v.peutAnnuler === (Date.now() < lim), `demande sans heure pour le ${j2} → ${v.peutAnnuler ? 'annulable jusqu’au ' + v.limite : 'refusée'} (référence ${ouv})`);

    console.log('Délai changé par l’admin : 48 h');
    await setRules({ annul_delai_h: 48 });
    v = await view(await mk('d48', { h: 30 }));
    ok(v.peutAnnuler === false && /moins de 48 h/.test(v.raison), `rendez-vous dans 30 h → « ${v.raison} »`);
    await setRules({ annul_delai_h: 24 });

    console.log('Limite : 2 annulations en 30 jours');
    const c1 = await mk('limite'), c2 = await mk('limite'), c3 = await mk('limite');
    ok((await call('POST', `/public/cancel/${c1}`, {})).s === 200, '1ʳᵉ annulation acceptée');
    ok((await call('POST', `/public/cancel/${c2}`, {})).s === 200, '2ᵉ annulation acceptée (deux annulations successives possibles)');
    v = await view(c3);
    ok(v.peutAnnuler === false && /déjà annulé 2 rendez-vous ces 30 derniers jours/.test(v.raison) && !/trop tard/i.test(v.raison),
      `3ᵉ : motif propre à la limite (pas « trop tard ») : « ${v.raison} »`);
    await db.query("UPDATE bookings SET status='rejected' WHERE cancel_token = ?", [c3]); // plus de demande en cours : seule la limite joue
    const b4 = await call('POST', '/bookings', { civilite: 'Mme', date: await openDay(), nom: 'TESTANN', prenom: 'Nouvelle', tel: '+229 0177000001', email: 'limite@example.invalid' });
    ok(b4.s === 409 && b4.j.code === 'TROP_ANNULATIONS', `nouvelle réservation → ${b4.s} : ${b4.j.error}`);

    await db.query("UPDATE bookings SET status='accepted' WHERE cancel_token = ?", [c3]);
    console.log('Limite changée par l’admin');
    await setRules({ annul_max: 3 });
    v = await view(c3);
    ok(v.peutAnnuler === true, 'limite passée à 3 → la 3ᵉ annulation redevient possible');
    await setRules({ annul_max: 0 });
    v = await view(c3);
    ok(v.peutAnnuler === true, '0 = illimité → annulable');
    await db.query("UPDATE bookings SET status='cancelled' WHERE email='limite@example.invalid' AND status='accepted'");
    const b5 = await call('POST', '/bookings', { civilite: 'Mme', date: await openDay(), nom: 'TESTANN', prenom: 'Illimite', tel: '+229 0177000001', email: 'limite@example.invalid' });
    ok(b5.s === 201, `réservation possible sans limite (${b5.s})`);
    await setRules({ annul_max: 2, annul_jours: 30 });

    console.log('Validation des réglages');
    ok((await setRules({ annul_delai_h: 500 })).s === 400, 'délai de 500 h → 400');
    ok((await setRules({ annul_max: -1 })).s === 400, 'limite négative → 400');
    ok((await setRules({ annul_jours: 0 })).s === 400, 'période de 0 jour → 400');
    ok((await call('PUT', '/admin/settings', { annul_max: 99 })).s === 401, 'visiteur sans connexion → 401');

    console.log('Textes publics');
    const m = (await call('GET', `/public/month?year=${new Date().getFullYear()}&month=${new Date().getMonth()}`)).j;
    ok(m.annul && m.annul.delai === 24 && m.annul.max === 2 && m.annul.jours === 30, `règles envoyées aux visiteurs : ${JSON.stringify(m.annul)}`);
  } finally {
    await db.query("DELETE FROM bookings WHERE nom = 'TESTANN'");
    const cur = (await A.call('GET', '/admin/settings')).j; delete cur.general;
    await A.call('PUT', '/admin/settings', { ...cur, annul_delai_h: st0.annul_delai_h ?? 24, annul_max: st0.annul_max ?? 2, annul_jours: st0.annul_jours ?? 30 });
    await db.end();
  }
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées, règles restaurées`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0));
})().catch((e) => { console.error(e); process.exit(1); });
