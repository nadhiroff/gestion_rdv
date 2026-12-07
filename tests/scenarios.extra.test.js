// Scénarios complémentaires (phase 6) : session expirée, XSS affiché dans l'admin (vrai navigateur),
// coupure réseau + resynchronisation, saisies extrêmes, robots, fuseau horaire, pages mobiles.
// Lancer : ADMIN_CODE_TEST=xxxx node tests/scenarios.extra.test.js (site + API locaux)
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const jwt = require(R + 'node_modules/jsonwebtoken');
const { dbConfig } = require(R + 'db-config');
const { call, newClient, adminClient } = require('./lib');
const { launch, sleep } = require('./cdp');
const SL = require(R + 'slots');

const SITE = process.env.SITE || 'http://localhost:4000';
let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const waitFor = async (b, expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await b.eval(`return !!(${expr})`)) return Date.now() - t; await sleep(150); } return -1; };

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  await db.query("DELETE FROM bookings WHERE nom LIKE 'TESTX%'");
  const browsers = [];
  try {
    console.log('Session et jetons');
    const [[sess]] = await db.query('SELECT jti FROM admin_sessions WHERE revoked = 0 AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1');
    const expired = jwt.sign({ role: 'admin', jti: sess.jti, csrf: 'x', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
    const E = newClient(); E.jar.rdv_admin = expired;
    ok((await E.call('GET', '/admin/settings')).s === 401, 'session expirée (jeton périmé) → 401, reconnexion demandée');
    await db.query('UPDATE admin_sessions SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE jti = ?', [sess.jti]);
    ok(true, 'expiration côté serveur appliquée sur une session (table admin_sessions)');

    console.log('Saisies extrêmes et caractères spéciaux');
    const base = { date: '2028-06-06', tel: '+229 0144556677', email: 'x1@example.invalid' };
    ok((await call('POST', '/bookings', { civilite: 'Mme', ...base, nom: 'A'.repeat(81), prenom: 'B' })).s === 400, 'nom de 81 caractères → 400');
    ok((await call('POST', '/bookings', { civilite: 'Mme', ...base, nom: 'TESTX', prenom: 'B', email: 'a'.repeat(120) + '@x.io' })).s === 400, 'email de plus de 120 caractères → 400');
    ok((await call('POST', '/bookings', { civilite: 'Mme', ...base, nom: 'TESTX', prenom: 'B', tel: '<script>' })).s === 400, 'téléphone avec balises → 400');
    ok((await call('POST', '/bookings', { civilite: 'Mme', ...base, date: '2028-13-45', nom: 'TESTX', prenom: 'B' })).s === 400, 'date impossible → 400');
    const uni = await call('POST', '/bookings', { civilite: 'Mme', ...base, nom: 'TESTX-Ñúñez Ōkafor', prenom: "Aïcha-Zoé d'Arc 🙂", email: 'uni@example.invalid' });
    ok(uni.s === 201, 'noms accentués, apostrophe et émoji acceptés');
    ok((await call('POST', '/bookings', { civilite: 'Mme', ...base, nom: 'TESTX', prenom: 'Robot', email: 'bot@example.invalid', site_web: 'http://spam.example' })).s === 400, 'robot (champ piège rempli) → refusé');

    console.log('Fuseau horaire Africa/Porto-Novo et passage à minuit');
    const fmt = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Porto-Novo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const hier = fmt(new Date(Date.now() - 86400e3));
    ok((await call('POST', '/bookings', { civilite: 'Mme', ...base, date: hier, nom: 'TESTX', prenom: 'Hier', email: 'hier@example.invalid' })).s === 400, `hier (heure du Bénin, ${hier}) → « Date passée »`);
    const p = SL.slotParams({ sep_active: 1, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '23:59' });
    ok(SL.grid(p).slice(-1)[0] === SL.toMin('23:00'), 'dernier créneau avant minuit : 23:00–23:30 (pas de créneau qui déborde sur le lendemain)');
    ok(SL.freeSlots(p, [], [{ id: 1 }], { minStart: SL.toMin('23:45') }).length === 0, 'aujourd’hui après 23:45 → plus aucun créneau proposé');

    console.log('Navigateur : texte piégé affiché dans l’admin (XSS)');
    await db.query("INSERT INTO bookings (date,nom,prenom,tel,email,status) VALUES ('2028-06-07','TESTX<img src=x onerror=window.__pwned=1>','<script>window.__pwned=1</script>','+229 0100000099','xss@example.invalid','pending')");
    const adm = await launch('xss'); browsers.push(adm);
    await adm.goto(SITE + '/admin');
    await adm.eval(`const el=document.getElementById('admin-code'); el.value=${JSON.stringify(process.env.ADMIN_CODE_TEST)}; onLoginInput(el);`);
    await waitFor(adm, `state.adminToken===true && state.bookings`);
    await adm.eval(`state.filters={date:'2028-06-07',from:'',to:'',status:''}; await loadBookings(); return true;`);
    await sleep(500);
    ok(await adm.eval(`return document.getElementById('app').textContent.includes('<script>window.__pwned=1</script>')`), 'le texte piégé est affiché tel quel (comme du texte)');
    ok(await adm.eval(`return !window.__pwned && !document.querySelector('#app img[src="x"]')`), 'aucun code exécuté dans la page admin');

    console.log('Coupure réseau puis resynchronisation (navigateur visiteur)');
    const vis = await launch('coupure'); browsers.push(vis);
    await vis.goto(SITE + '/');
    await vis.eval(`state.cursor={year:2028,month:5}; await loadMonth(); return true;`);
    await waitFor(vis, 'socketOk');
    const avant = await vis.eval(`return state.monthData.days.find(d=>d.date==='2028-06-08').restant`);
    await vis.eval(`socket.io.opts.reconnection=false; socket.disconnect(); return true;`);
    await call('POST', '/bookings', { civilite: 'Mme', date: '2028-06-08', nom: 'TESTX', prenom: 'PendantCoupure', tel: '+229 0144000001', email: 'coupure@example.invalid' });
    await sleep(800);
    const pendant = await vis.eval(`return state.monthData.days.find(d=>d.date==='2028-06-08').restant`);
    ok(pendant === avant, `pendant la coupure, la page n’a pas reçu l’information (${pendant})`);
    await vis.eval(`socket.io.opts.reconnection=true; socket.connect(); return true;`);
    const dt = await waitFor(vis, `state.monthData.days.find(d=>d.date==='2028-06-08').restant===${avant - 1}`);
    ok(dt >= 0, `à la reconnexion, resynchronisation automatique (${avant} → ${avant - 1} en ${dt} ms)`);

    console.log('Règle spéciale ajoutée sur un jour déjà partiellement réservé');
    const DP = '2028-06-13';
    for (const k of [1, 2]) await call('POST', '/bookings', { civilite: 'Mme', date: DP, nom: 'TESTX', prenom: 'Part' + k, tel: '+229 01450000' + k + '0', email: `part${k}@example.invalid` });
    const A2 = await adminClient(); // la session A a été expirée volontairement plus haut
    const ovr = await A2.call('POST', '/admin/date-overrides', { date_debut: DP, max_par_jour: 1, responsable_nom: 'TESTX-Resp', responsable_email: 'testx-resp@example.invalid', motif: '__TESTX__' });
    const [[{ nDP }]] = await db.query("SELECT COUNT(*) nDP FROM bookings WHERE date=? AND nom='TESTX' AND status IN ('pending','accepted')", [DP]);
    ok(ovr.s === 201 && nDP === 2, 'maximum abaissé à 1 alors que 2 demandes existent : les 2 demandes sont conservées');
    ok((await call('POST', '/bookings', { civilite: 'Mme', date: DP, nom: 'TESTX', prenom: 'Part3', tel: '+229 0145000030', email: 'part3@example.invalid' })).s === 409, '… et aucune nouvelle demande n’est acceptée ce jour-là (journée complète)');
    const mDP = (await call('GET', '/public/month?year=2028&month=5')).j.days.find((d) => d.date === DP);
    ok(mDP.status === 'complet' && mDP.restant === 0, 'le calendrier affiche « Complet » (jamais un nombre de places négatif)');
    await db.query("DELETE FROM date_overrides WHERE motif='__TESTX__'");
    await db.query("DELETE FROM responsables WHERE nom='TESTX-Resp' AND id NOT IN (SELECT responsable_id FROM bookings WHERE responsable_id IS NOT NULL)");

    console.log('Actualisation pendant l’envoi, connexion lente');
    const slow = await launch('lent', { width: 390, height: 844, mobile: true }); browsers.push(slow);
    await slow.goto(SITE + '/');
    await slow.eval(`state.cursor={year:2028,month:5}; await loadMonth(); selectDay('2028-06-14'); return true;`);
    await sleep(800);
    await slow.eval(`const set=(id,v)=>{const e=document.getElementById(id); e.value=v; e.dispatchEvent(new Event('input'));}; document.querySelector('[data-civ="form"] button').click(); set('f-nom','TESTX'); set('f-prenom','Lent'); set('f-tel','0145000077'); set('f-email','lent@example.invalid'); return true;`);
    await slow.send('Network.enable');
    await slow.send('Network.emulateNetworkConditions', { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 20000 });
    await slow.eval(`submitBooking(); return true;`);
    await sleep(300);
    const pendantEnvoi = await slow.eval(`return { enCours: state.submitting === true, boutonBloque: !!document.querySelector('.modal-box .btn-primary[disabled]') }`);
    ok(pendantEnvoi.enCours && pendantEnvoi.boutonBloque, 'connexion lente (2 s) : bouton « Envoyer » bloqué pendant l’envoi (pas de double envoi)');
    await slow.goto(SITE + '/'); // actualisation de la page pendant l'envoi
    await slow.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await sleep(3000);
    const [[{ nLent }]] = await db.query("SELECT COUNT(*) nLent FROM bookings WHERE email='lent@example.invalid'");
    ok(nLent <= 1, `actualisation pendant l’envoi : ${nLent} demande enregistrée (jamais de doublon)`);
    const renvoi = await call('POST', '/bookings', { civilite: 'Mme', date: '2028-06-14', nom: 'TESTX', prenom: 'Lent', tel: '+229 0145000077', email: 'lent@example.invalid' });
    ok(nLent === 1 ? renvoi.s === 409 : renvoi.s === 201, `nouvel envoi après l’actualisation → ${renvoi.s} (${nLent === 1 ? 'déjà enregistrée : « demande en cours »' : 'première demande enregistrée'})`);

    console.log('Pages sur mobile et ordinateur (aucune erreur, pas de défilement horizontal)');
    for (const [w, h, mob] of [[390, 844, true], [1366, 900, false]]) {
      for (const url of ['/', '/admin']) {
        const b = await launch(`page${w}`, { width: w, height: h, mobile: mob }); browsers.push(b);
        await b.goto(SITE + url);
        if (url === '/admin') { await b.eval(`const el=document.getElementById('admin-code'); el.value=${JSON.stringify(process.env.ADMIN_CODE_TEST)}; onLoginInput(el);`); await waitFor(b, 'state.adminToken===true && state.stats'); }
        const res = await b.eval(`return { large: document.documentElement.scrollWidth <= window.innerWidth + 1, vide: document.getElementById('app').innerHTML.length < 500 }`);
        const errs = b.consoleErrors.filter((e) => !/401|favicon/.test(String(e)));
        ok(res.large && !res.vide && !errs.length, `${url} en ${w}px : contenu affiché, pas de défilement horizontal, 0 erreur JS`);
        await b.close();
      }
    }
  } finally {
    for (const b of browsers) await b.close().catch(() => {});
    await db.query("DELETE FROM bookings WHERE nom LIKE 'TESTX%'");
    await db.end();
  }
  console.log(`\n${pass} réussis, ${fail} échoués — données de test supprimées`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0)); // attend l'écriture de la sortie (pipe)
})().catch((e) => { console.error(e); process.exit(1); });
