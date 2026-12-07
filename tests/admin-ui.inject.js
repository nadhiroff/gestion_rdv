// Tests navigateur de la phase 1 (boutons, œil, anti double clic) : script injecté dans la page admin connectée (voir tests/README.md).
const R = []; const ok = (c, l) => R.push((c ? '✓ ' : '✗ ÉCHEC ') + l);
const dis = sel => { const e = typeof sel === 'string' ? document.querySelector(sel) : sel; return !e ? 'absent' : e.disabled; };
const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); };
const wait = ms => new Promise(r => setTimeout(r, ms));
let puts = 0; const of = window.fetch; window.fetch = (u, o) => { if (o && o.method === 'PUT' && String(u).includes('/admin/settings')) puts++; return of(u, o); };
(async () => {
  // Connexion par cookie (le code est fourni par le lanceur dans window.__CODE, jamais écrit ici)
  await wait(800);
  await api('/admin/login', { method: 'POST', body: JSON.stringify({ code: window.__CODE }) });
  state.adminToken = true; state.adminSection = 'reglages'; await loadAdminData();
  await wait(1000);
  const RESP = '.btn-save-settings[data-part="resp"]', JOURS = '.btn-save-settings[data-part="jours"]';
  // --- Enregistrer (Responsable & capacité / Jours fermés)
  ok(dis(RESP) === true && dis(JOURS) === true, '[B1] sans modification : les deux « Enregistrer » sont désactivés');
  const max0 = document.getElementById('s-max').value;
  set('s-max', String(Number(max0) + 1)); ok(dis(RESP) === false, '[B2] maximum modifié → « Enregistrer » (Responsable) activé');
  ok(dis(JOURS) === true, '[B3] … « Enregistrer » (Jours fermés) reste désactivé (jours inchangés)');
  set('s-max', max0); ok(dis(RESP) === true, '[B4] valeur d’origine remise → de nouveau désactivé');
  set('s-email', 'pas-un-email'); ok(dis(RESP) === true, '[B5] email invalide → désactivé');
  set('s-email', JSON.parse(lastServer.settings).responsable_email || ''); 
  set('s-max', '0'); ok(dis(RESP) === true, '[B6] maximum 0 → désactivé');
  set('s-max', max0);
  toggleClosedWeekday(2); await wait(50); ok(dis(JOURS) === false, '[B7] un jour fermé coché → « Enregistrer » (Jours fermés) activé');
  ok(hasUnsavedChanges() === true, '[B8] modification non enregistrée détectée (avertissement avant de quitter)');
  toggleClosedWeekday(2); await wait(50); ok(dis(JOURS) === true, '[B9] jour décoché (retour à l’origine) → désactivé');
  ok(hasUnsavedChanges() === false, '[B10] plus rien de modifié → pas d’avertissement');
  // double clic sur Enregistrer → un seul envoi
  set('s-max', String(Number(max0) + 2));
  const btn = document.querySelector(RESP); btn.click(); btn.click(); saveAdminSettings(); 
  await wait(1500);
  ok(puts === 1, `[B11] triple clic sur « Enregistrer » → ${puts} envoi(s) (attendu 1)`);
  ok(dis(RESP) === true, '[B12] après enregistrement réussi → de nouveau désactivé');
  // remise de la valeur d’origine (enregistrée)
  set('s-max', max0); document.querySelector(RESP).click(); await wait(1500);
  ok(JSON.parse(lastServer.settings).max_par_jour === Number(max0), '[B13] valeur d’origine ré-enregistrée');
  // --- Code d’accès : œil
  const eyes = [...document.querySelectorAll('.pw-eye')];
  ok(eyes.length === 3 && eyes.every(b => b.tagName === 'BUTTON' && b.type === 'button'), '[E1] 3 boutons œil (vrais boutons → atteignables au clavier : Tab, Entrée/Espace)');
  ok(['c-current', 'c-new', 'c-confirm'].every(id => document.getElementById(id).type === 'password'), '[E2] par défaut, les 3 codes sont masqués');
  eyes.forEach(b => b.click());
  ok(['c-current', 'c-new', 'c-confirm'].every(id => document.getElementById(id).type === 'text') && eyes.every(b => b.getAttribute('aria-label') === 'Masquer le code' && b.getAttribute('aria-pressed') === 'true'), '[E3] clic → codes affichés, libellé « Masquer le code »');
  eyes.forEach(b => b.click());
  ok(['c-current', 'c-new', 'c-confirm'].every(id => document.getElementById(id).type === 'password') && eyes.every(b => b.getAttribute('aria-label') === 'Afficher le code'), '[E4] 2e clic → masqués, libellé « Afficher le code »');
  eyes[0].focus(); ok(document.activeElement === eyes[0], '[E5] le bouton œil reçoit le focus clavier');
  // --- Changer le code
  ok(dis('#btn-code') === true, '[C1] champs vides → « Changer le code » désactivé');
  set('c-current', 'code-actuel-quelconque'); set('c-new', 'abcdefgh'); ok(dis('#btn-code') === true, '[C2] confirmation vide → désactivé');
  set('c-confirm', 'abcdefgx'); ok(dis('#btn-code') === true && !document.getElementById('code-hint').hidden, '[C3] confirmation différente → désactivé + message');
  set('c-new', 'abcd'); set('c-confirm', 'abcd'); ok(dis('#btn-code') === true, '[C4] nouveau code de 4 caractères (minimum 8) → désactivé');
  set('c-new', 'abcdefgh'); set('c-confirm', 'abcdefgh'); ok(dis('#btn-code') === false, '[C5] 3 champs remplis et identiques → activé');
  set('c-current', ''); set('c-new', ''); set('c-confirm', '');
  // --- Congés & exceptions
  setAdminSection('exceptions'); await wait(200);
  ok(dis('#btn-block') === true, '[P1] « Bloquer » désactivé sans date de début');
  set('b-debut', '2027-08-10'); ok(dis('#btn-block') === false, '[P2] date de début valide → « Bloquer » activé');
  set('b-fin', '2027-08-01'); ok(dis('#btn-block') === true, '[P3] date de fin antérieure → désactivé');
  set('b-fin', '2027-08-12'); ok(dis('#btn-block') === false, '[P4] date de fin postérieure → activé');
  ok(dis('#btn-override') === true, '[R1] « Ajouter la règle » désactivé sans date');
  set('o-debut', '2027-08-10'); ok(dis('#btn-override') === true, '[R2] date seule (aucun élément de règle) → désactivé');
  set('o-max', '5'); ok(dis('#btn-override') === false, '[R3] date + maximum → activé');
  set('o-max', ''); set('o-email', 'mauvais'); ok(dis('#btn-override') === true, '[R4] email invalide → désactivé');
  set('o-email', 'resp@exemple.com'); ok(dis('#btn-override') === false, '[R5] email valide seul → activé');
  set('o-fin', '2027-08-01'); ok(dis('#btn-override') === true, '[R6] fin avant début → désactivé');
  document.body.setAttribute('data-log', R.join(' ## '));
})().catch(e => document.body.setAttribute('data-log', 'ERREUR ' + e.message));
