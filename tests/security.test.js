// Tests de sécurité (phase 3). Lancer : ADMIN_CODE_TEST=xxxx node tests/security.test.js (API LOCALE)
const path = require('path');
const crypto = require('crypto');
const R = path.join(__dirname, '..', 'backend') + '/';
require(R + 'node_modules/dotenv').config({ path: R + '.env' });
const jwt = require(R + 'node_modules/jsonwebtoken');
const { newClient, adminClient, call, BASE } = require('./lib');

let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const CODE = process.env.ADMIN_CODE_TEST;

(async () => {
  console.log('Connexion et cookie de session');
  const bad = await newClient().call('POST', '/admin/login', { code: 'mauvais-code' });
  ok(bad.s === 401, 'mauvais code → 401');
  const raw = await fetch(BASE + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.99.0.1' }, body: JSON.stringify({ code: CODE }) });
  const cookies = raw.headers.getSetCookie();
  const sess = cookies.find((c) => c.startsWith('rdv_admin='));
  const body = await raw.json();
  ok(raw.status === 200 && !body.token, 'bon code → 200, aucun jeton dans la réponse (rien en localStorage)');
  ok(!!sess && /HttpOnly/i.test(sess) && /SameSite=Strict/i.test(sess), 'cookie de session HttpOnly + SameSite=Strict');
  ok(cookies.some((c) => c.startsWith('rdv_csrf=') && !/HttpOnly/i.test(c)), 'cookie anti-CSRF lisible par la page (double soumission)');

  const A = await adminClient();
  console.log('Contrôle d’accès et CSRF');
  ok((await call('GET', '/admin/settings')).s === 401, 'route admin sans session → 401');
  ok((await A.call('GET', '/admin/settings')).s === 200, 'route admin avec session → 200');
  const s0 = (await A.call('GET', '/admin/settings')).j;
  const body0 = { responsable_nom: s0.responsable_nom, responsable_email: s0.responsable_email, max_par_jour: s0.max_par_jour, jours_fermes: s0.jours_fermes, version: s0.version };
  ok((await A.call('PUT', '/admin/settings', body0, { 'X-CSRF-Token': '' })).s === 403, 'modification sans jeton CSRF → 403');
  ok((await A.call('PUT', '/admin/settings', body0, { 'X-CSRF-Token': 'faux' })).s === 403, 'modification avec faux jeton CSRF → 403');
  ok((await A.call('PUT', '/admin/settings', body0)).s === 200, 'modification avec le bon jeton CSRF → 200');
  body0.version++;

  console.log('Jetons falsifiés');
  const forgeNone = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ role: 'admin', jti: 'x', csrf: 'y' })).toString('base64url') + '.';
  const c1 = newClient(); c1.jar.rdv_admin = forgeNone;
  ok((await c1.call('GET', '/admin/settings')).s === 401, 'jeton « alg: none » → 401');
  const c2 = newClient(); c2.jar.rdv_admin = jwt.sign({ role: 'admin', jti: 'a'.repeat(32), csrf: 'z' }, 'autre-secret');
  ok((await c2.call('GET', '/admin/settings')).s === 401, 'jeton signé avec un autre secret → 401');
  const c3 = newClient(); c3.jar.rdv_admin = jwt.sign({ role: 'admin', jti: crypto.randomBytes(16).toString('hex'), csrf: 'z' }, process.env.JWT_SECRET);
  ok((await c3.call('GET', '/admin/settings')).s === 401, 'jeton bien signé mais session inconnue → 401');

  console.log('Déconnexion et changement de code');
  const L = await adminClient();
  const stolen = { ...L.jar };
  ok((await L.call('POST', '/admin/logout', {})).s === 200, 'déconnexion → 200');
  const thief = newClient(); Object.assign(thief.jar, stolen);
  ok((await thief.call('GET', '/admin/settings')).s === 401, 'ancien cookie réutilisé après déconnexion → 401 (révoqué côté serveur)');
  const other = await adminClient();
  ok((await A.call('POST', '/admin/change-code', { currentCode: CODE, newCode: 'court' })).s === 400, 'nouveau code de moins de 8 caractères → 400');
  ok((await A.call('POST', '/admin/change-code', { currentCode: 'faux-code-actuel', newCode: 'abcdefgh1' })).s === 400, 'code actuel faux → 400');
  const tmp = 'Tmp-' + crypto.randomBytes(6).toString('hex');
  ok((await A.call('POST', '/admin/change-code', { currentCode: CODE, newCode: tmp })).s === 200, 'changement de code (temporaire) → 200');
  ok((await other.call('GET', '/admin/settings')).s === 401, 'l’AUTRE session admin est déconnectée');
  ok((await A.call('GET', '/admin/settings')).s === 200, 'la session qui a changé le code reste active');
  ok((await A.call('POST', '/admin/change-code', { currentCode: tmp, newCode: CODE.length >= 8 ? CODE : CODE + CODE })).s === 200, 'code remis (code de test d’origine)');
  if (CODE.length < 8) console.log('  ! ADMIN_CODE_TEST fait moins de 8 caractères : le code local a été remis en le doublant. Relancez avec ADMIN_CODE_TEST=' + '<code doublé>');

  console.log('Limitation des tentatives (même adresse IP)');
  const ipFix = { 'X-Forwarded-For': '10.250.250.' + (Date.now() % 200 + 1) };
  const brute = newClient(); let codes = [];
  for (let i = 0; i < 11; i++) codes.push((await brute.call('POST', '/admin/login', { code: 'essai' + i }, ipFix)).s);
  ok(codes.slice(0, 10).every((c) => c === 401) && codes[10] === 429, `10 codes faux puis le 11e → ${codes[10]} (bloqué 15 min)`);

  console.log('En-têtes, CORS, requêtes malformées');
  const h = (await call('GET', '/public/blocked-dates')).headers;
  ok(/frame-ancestors 'none'/.test(h.get('content-security-policy') || ''), 'Content-Security-Policy (frame-ancestors none)');
  ok(h.get('x-content-type-options') === 'nosniff' && !h.get('x-powered-by'), 'nosniff + pas d’en-tête X-Powered-By');
  const evil = await fetch(BASE + '/api/public/blocked-dates', { headers: { Origin: 'https://site-malveillant.example' } });
  ok(!evil.headers.get('access-control-allow-origin'), 'origine étrangère → aucune autorisation CORS');
  const bigr = await fetch(BASE + '/api/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nom: 'x'.repeat(50000) }) });
  ok(bigr.status === 413, 'corps de 50 Ko → 413');
  const malf = await fetch(BASE + '/api/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"nom": ' });
  ok(malf.status === 400, 'JSON mal formé → 400 (pas d’erreur 500)');
  const inj = await call('POST', '/bookings', { civilite: 'Mme', date: "2027-01-01' OR '1'='1", nom: "Robert'); DROP TABLE bookings;--", prenom: 'x', tel: '+229 0100000000', email: 'inj@example.invalid' });
  ok(inj.s === 400, `injection SQL dans les champs → ${inj.s} (rejetée, aucune erreur serveur)`);

  console.log(`\n${pass} réussis, ${fail} échoués`);
  process.stdout.write('', () => process.exit(fail ? 1 : 0)); // attend l'écriture de la sortie (pipe)
})().catch((e) => { console.error(e); process.exit(1); });
