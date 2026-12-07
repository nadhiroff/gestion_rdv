// Phase 7 : temps réel entre clients VRAIMENT séparés — 3 processus Chromium distincts (profils, cookies et
// sessions isolés), pilotés en temps réel par le protocole DevTools, agissant en parallèle.
// Lancer : ADMIN_CODE_TEST=xxxx node tests/realtime.browser.test.js   (site + API locaux sur http://localhost:4000)
// Active temporairement « le client choisit son heure » puis restaure les réglages.
const path = require('path');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const mysql = require(R + 'node_modules/mysql2/promise');
const { dbConfig } = require(R + 'db-config');
const { adminClient } = require('./lib');
const { launch, sleep } = require('./cdp');

const SITE = process.env.SITE || 'http://localhost:4000';
const DATE = '2028-05-09'; // mardi
let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const waitFor = async (b, expr, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await b.eval(`return !!(${expr})`)) return Date.now() - t; await sleep(100); } return -1; };

(async () => {
  const db = await mysql.createConnection(dbConfig());
  const A = await adminClient();
  const s0 = (await A.call('GET', '/admin/slot-settings')).j;
  await db.query("DELETE FROM bookings WHERE nom='TESTRT'");
  await A.call('PUT', '/admin/slot-settings', { ...s0, sep_active: true, client_choisit_heure: true, client_choisit_responsable: false, version: s0.version });
  let va, vb, ad;
  try {
    [va, vb, ad] = await Promise.all([launch('visiteurA'), launch('visiteurB'), launch('admin')]);
    await Promise.all([va.goto(SITE + '/'), vb.goto(SITE + '/'), ad.goto(SITE + '/admin')]);
    // Admin : connexion par le vrai formulaire (connexion automatique dès 8 caractères)
    await waitFor(ad, `!!document.getElementById('admin-code')`); // la page vérifie d'abord la session
    await ad.eval(`const el=document.getElementById('admin-code'); el.value=${JSON.stringify(process.env.ADMIN_CODE_TEST)}; onLoginInput(el);`);
    ok((await waitFor(ad, `state.adminToken===true && state.stats`)) >= 0, 'admin connecté par le formulaire (navigateur 3)');
    const goMonth = `state.cursor={year:2028,month:4}; await loadMonth(); return true;`;
    await Promise.all([va.eval(goMonth), vb.eval(goMonth), ad.eval(goMonth)]);
    ok((await waitFor(va, `socketOk`)) >= 0 && (await waitFor(ad, `socketOk`)) >= 0, 'visiteur A et admin connectés en WebSocket');
    const avant = await va.eval(`return state.monthData.days.find(d=>d.date==='${DATE}').restant`);
    const attenteAvant = await ad.eval(`return state.stats.en_attente`);
    const cookieIsoles = await va.eval(`return document.cookie.includes('rdv_csrf')`);
    ok(cookieIsoles === false, 'cookies isolés : le visiteur A n’a pas la session de l’admin');

    // Visiteur B réserve par l'interface
    await vb.eval(`selectDay('${DATE}'); return true;`);
    await waitFor(vb, `document.querySelectorAll('.slot-chip').length>0`);
    const t0 = Date.now();
    const heure = await vb.eval(`
      document.querySelector('.slot-chip').click();
      const set=(id,v)=>{const e=document.getElementById(id); e.value=v; e.dispatchEvent(new Event('input'));};
      document.querySelector('[data-civ="form"] button').click(); set('f-nom','TESTRT'); set('f-prenom','Bob'); set('f-tel','0199887766'); set('f-email','rt-bob@example.invalid');
      await submitBooking(); return state.confirmed && state.confirmed.heure;`);
    ok(/^\d\d:\d\d$/.test(heure || ''), `visiteur B (navigateur 2) réserve ${heure} par l'interface`);

    // Les deux AUTRES navigateurs doivent voir le changement sans recharger
    const dA = await waitFor(va, `state.monthData.days.find(d=>d.date==='${DATE}').restant===${avant - 1}`);
    ok(dA >= 0, `visiteur A voit les places passer de ${avant} à ${avant - 1} sans recharger (${dA >= 0 ? Date.now() - t0 + ' ms après la réservation' : 'jamais'})`);
    const dAd = await waitFor(ad, `state.stats.en_attente===${attenteAvant + 1} && document.getElementById('app').innerHTML.includes('Bob TESTRT')`);
    ok(dAd >= 0, `admin voit la nouvelle demande dans son tableau sans recharger (${dAd >= 0 ? Date.now() - t0 + ' ms' : 'jamais'})`);
    ok(/^\(\d+\) Admin/.test(await ad.eval('return document.title')), 'titre de l’onglet admin mis à jour (« (n) Admin… »)');

    // Le créneau pris disparaît chez un visiteur qui avait la fenêtre ouverte sur ce jour
    const nbResp = await ad.eval(`return state.responsables.filter(r=>r.actif).length`);
    await va.eval(`selectDay('${DATE}'); return true;`);
    await waitFor(va, `state.daySlots && state.daySlots.slots`);
    const libres = await va.eval(`const x=state.daySlots.slots.find(x=>x.heure===${JSON.stringify(heure)}); return x ? x.libres : 0`);
    ok(libres === nbResp - 1, `visiteur A : à ${heure}, ${libres} responsable(s) encore libre(s) sur ${nbResp} (un de moins)`);

    // L'admin bloque le jour : la fenêtre de A se met à jour seule
    await ad.eval(`await api('/admin/blocked-dates',{method:'POST',body:JSON.stringify({date_debut:'${DATE}',motif:'TESTRT'})}); return true;`);
    const dB = await waitFor(va, `state.daySlots && state.daySlots.slots.length===0`);
    ok(dB >= 0, `admin bloque le jour → plus aucun horaire chez le visiteur A, sans recharger (${dB} ms)`);
    const fermeA = await waitFor(va, `state.monthData.days.find(d=>d.date==='${DATE}').status==='ferme'`);
    ok(fermeA >= 0, 'le jour passe « Fermé » dans le calendrier du visiteur A');

    const errs = [...va.consoleErrors, ...vb.consoleErrors, ...ad.consoleErrors].filter((e) => !/favicon|ERR_|429|409|401/.test(String(e)));
    ok(errs.length === 0, `aucune erreur JavaScript dans les 3 navigateurs${errs.length ? ' : ' + errs.slice(0, 3).join(' ; ') : ''}`);
  } finally {
    await Promise.all([va, vb, ad].filter(Boolean).map((b) => b.close()));
    await db.query("DELETE FROM bookings WHERE nom='TESTRT'");
    await db.query("DELETE FROM blocked_dates WHERE motif='TESTRT'");
    const cur = (await A.call('GET', '/admin/slot-settings')).j;
    await A.call('PUT', '/admin/slot-settings', { ...s0, version: cur.version });
    await db.end();
  }
  console.log(`\n${pass} réussis, ${fail} échoués — réglages restaurés`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0)); // attend l'écriture de la sortie (pipe)
})().catch((e) => { console.error(e); process.exit(1); });
