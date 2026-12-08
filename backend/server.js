require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');
const V = require('./validate'); // validation des formulaires admin
const SL = require('./slots'); // moteur des créneaux (phase 2)
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');

// Nettoie une variable d'environnement : enlève les espaces avant/après, et retire
// des guillemets simples ou doubles si l'utilisateur les a mis autour de la valeur
// dans le .env (ex: SMTP_PASSWORD='abcd efgh' -> abcd efgh, PAS "'abcd efgh'").
// C'est une cause très fréquente d'échec d'authentification SMTP : dotenv ne retire
// PAS toujours les guillemets, et une valeur littérale avec des guillemets ou des
// espaces en trop n'est plus le bon mot de passe pour Gmail.
function cleanEnv(name, { stripSpaces = false } = {}) {
  let v = process.env[name];
  if (v === undefined || v === null) return '';
  v = String(v).trim();
  if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
    v = v.slice(1, -1).trim();
  }
  if (stripSpaces) v = v.replace(/\s+/g, '');
  return v;
}

const app = express();
// Derrière un proxy HTTPS (Coolify, Nginx, Apache...) : fait confiance à
// X-Forwarded-Proto pour que req.protocol soit https et que le contrôle
// same-origin CORS fonctionne sans rien configurer.
app.set('trust proxy', 1);
app.disable('x-powered-by');
// En-têtes de sécurité. 'unsafe-inline' reste nécessaire pour les scripts : la page utilise
// des gestionnaires onclick="…" dans le HTML (aucun script externe n'est autorisé).
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'", 'ws:', 'wss:'],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      upgradeInsecureRequests: null,
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(express.json({ limit: '20kb' })); // corps de requête limité (anti abus)
app.use(cookieParser());

// Empêche qu'une erreur dans une route async ne fasse planter tout le serveur :
// chaque route est enveloppée, toute exception est transformée en réponse 500
// au lieu de faire planter le process Node (cause de vos "ERR_CONNECTION_REFUSED").
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
// Filet de sécurité supplémentaire : si jamais une promesse rejetée s'échappe
// quand même, on la log au lieu de laisser Node tuer le process.
process.on('unhandledRejection', (err) => {
  console.error('Rejet de promesse non géré (le serveur continue de tourner):', err);
});
// Par défaut : uniquement le site lui-même (même origine). FRONTEND_ORIGIN ajoute d'autres origines
// (ex. Live Server en développement). « * » n'est plus accepté : les cookies de session l'interdisent.
const allowedOrigins = (process.env.FRONTEND_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
app.use(cors((req, callback) => {
  const origin = req.header('Origin');
  // Toujours autoriser : requêtes sans origine (curl, Postman) et la page servie
  // par ce même serveur (ex: http://localhost:4000 -> http://localhost:4000/api).
  const sameOrigin = origin === `${req.protocol}://${req.get('host')}`;
  if (!origin || sameOrigin || allowedOrigins.includes(origin)) return callback(null, { origin: true, credentials: true });
  console.warn('Origine refusée par CORS:', origin, '(ajoutez-la à FRONTEND_ORIGIN dans .env)');
  callback(null, { origin: false });
}));

// ---------- MySQL ----------
// DATABASE_URL (une seule variable) ou DB_HOST/DB_USER/... : voir db-config.js
const pool = mysql.createPool({
  ...require('./db-config').dbConfig(),
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL || 15),
  dateStrings: true, // renvoie les colonnes DATE en 'YYYY-MM-DD' plutôt qu'en objets Date
});

// ---------- Email ----------
// SMTP_PASSWORD : les mots de passe d'application Gmail sont composés de 16 caractères
// sans espace ; Google les AFFICHE en 4 groupes de 4 séparés par des espaces pour la
// lisibilité, mais si vous les recopiez avec les espaces (ou entre guillemets) dans le
// .env, l'authentification échoue avec "Invalid login: 535-5.7.8 ...". On nettoie donc
// systématiquement le mot de passe (guillemets retirés + espaces retirés) avant de
// l'utiliser, en plus de recommander de le corriger directement dans le .env.
const SMTP_HOST = cleanEnv('SMTP_HOST');
const SMTP_PORT = Number(cleanEnv('SMTP_PORT') || 587);
const SMTP_SECURE = cleanEnv('SMTP_SECURE') === 'true';
const SMTP_USER = cleanEnv('SMTP_USER');
const SMTP_PASSWORD = cleanEnv('SMTP_PASSWORD', { stripSpaces: true });
const MAIL_FROM = cleanEnv('MAIL_FROM') || SMTP_USER;

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_SECURE,
  auth: { user: SMTP_USER, pass: SMTP_PASSWORD },
});

async function sendMail(to, subject, html, text) {
  if (!to) {
    console.warn(`Email non envoyé ("${subject}") : aucune adresse destinataire renseignée.`);
    return { ok: false, error: 'Aucune adresse destinataire' };
  }
  try {
    await transporter.sendMail({ from: MAIL_FROM, to, subject, html, text });
    return { ok: true };
  } catch (err) {
    console.error(`Erreur envoi email à ${to} ("${subject}"):`, err.message);
    return { ok: false, error: err.message };
  }
}

// File d'envoi des emails : les routes répondent tout de suite, les emails partent en arrière-plan
// (4 envois en parallèle au maximum pour ne pas saturer le serveur SMTP, une nouvelle tentative après 30 s).
const MAIL_PARALLEL = 4;
const mailQueue = []; let mailActive = 0;
function queueMail(to, subject, html, text, attempt = 1) {
  if (!to) return false;
  mailQueue.push({ to, subject, html, text, attempt });
  pumpMail();
  return true;
}
function pumpMail() {
  while (mailActive < MAIL_PARALLEL && mailQueue.length) {
    const m = mailQueue.shift(); mailActive++;
    sendMail(m.to, m.subject, m.html, m.text)
      .then((r) => { if (!r.ok && m.attempt < 2) setTimeout(() => queueMail(m.to, m.subject, m.html, m.text, m.attempt + 1), 30000).unref(); })
      .catch(() => {})
      .finally(() => { mailActive--; pumpMail(); });
  }
}

function formatDate(dateStr) {
  return new Date(dateStr + 'T00:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

// ---------- Emails : un seul design pour tous les messages ----------
// Les messageries (Gmail, Outlook…) suppriment souvent le bloc <style> : tout est donc écrit « en ligne »
// (tableaux + attributs bgcolor), lisible en mode clair comme en mode sombre.
const EM = {
  font: "font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  ink: '#1B2236', soft: '#5B6478', accent: '#3454D1', line: '#E3E7F0', tint: '#F4F6FB',
};
// Bouton « à toute épreuve » : fond plein sur la cellule ET sur le lien (jamais de texte blanc sans fond)
function emailButton(url, label, color = EM.accent) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:22px auto 8px"><tr>
    <td align="center" bgcolor="${color}" style="background:${color};border-radius:10px">
      <a href="${url}" target="_blank" style="display:inline-block;padding:14px 28px;${EM.font};font-size:15px;font-weight:700;line-height:1.2;color:#ffffff !important;text-decoration:none;border-radius:10px;border:1px solid ${color};background:${color}"><span style="color:#ffffff">${label}</span></a>
    </td></tr></table>`;
}
// Convertit les petits blocs utilisés dans les messages (h2, p, info-box, info-row) en styles en ligne
function inlineEmail(html) {
  return html
    .replace(/<div class="info-row"><span class="info-label">([\s\S]*?)<\/span><span class="info-value">([\s\S]*?)<\/span><\/div>/g,
      (m, l, v) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0"><tr>
        <td valign="top" width="120" style="${EM.font};font-size:13px;color:${EM.soft};padding:2px 10px 2px 0;width:120px">${l.replace(/\s*:\s*$/, '')}</td>
        <td valign="top" style="${EM.font};font-size:14px;font-weight:600;color:${EM.ink};padding:2px 0">${v}</td></tr></table>`)
    .replace(/<div class="info-box( warn)?">([\s\S]*?)<\/div>/g, (m, warn, inner) => {
      const [bg, bar] = warn ? ['#FFF6E5', '#DA8A00'] : [EM.tint, EM.accent];
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0"><tr>
        <td bgcolor="${bg}" style="background:${bg};border-left:4px solid ${bar};border-radius:8px;padding:14px 16px">${inner}</td></tr></table>`;
    })
    .replace(/<h2>/g, `<h2 style="${EM.font};margin:0 0 14px;font-size:20px;line-height:1.3;color:${EM.ink}">`)
    .replace(/<p>/g, `<p style="${EM.font};margin:0 0 12px;font-size:15px;line-height:1.6;color:#3A4256">`)
    .replace(/<p style="(?!font-family)/g, `<p style="${EM.font};margin:0 0 12px;font-size:15px;line-height:1.6;color:#3A4256;`) // le style propre au paragraphe passe après
    .replace(/<strong>/g, `<strong style="color:${EM.ink}">`);
}
function htmlTemplate(title, content) {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${escHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#EEF1F7">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EEF1F7" style="background:#EEF1F7"><tr><td align="center" style="padding:24px 12px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px">
      <tr><td bgcolor="#2D47B8" style="background:#2D47B8;background-image:linear-gradient(135deg,#23327A,#3454D1);border-radius:14px 14px 0 0;padding:24px 28px">
        <div style="${EM.font};font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#C9D3F5">Prise de rendez-vous</div>
        <div style="${EM.font};font-size:20px;font-weight:700;color:#ffffff;margin-top:4px">${escHtml(title)}</div>
      </td></tr>
      <tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid ${EM.line};border-top:0;border-radius:0 0 14px 14px;padding:28px">
        ${inlineEmail(content)}
      </td></tr>
      <tr><td align="center" style="${EM.font};font-size:12px;line-height:1.5;color:#8A92A6;padding:18px 12px 0">
        Cet email a été envoyé automatiquement, merci de ne pas y répondre.<br>Contact : rgz@rgz.bj · +229 01 62 00 00 62
      </td></tr>
    </table>
  </td></tr></table>
</body>
</html>`;
}

// Vérifie la connexion SMTP au démarrage : affiche clairement en console si les
// identifiants SMTP du .env sont valides, pour diagnostiquer rapidement pourquoi
// les emails ne partent pas (au lieu de le découvrir après une demande manquée).
async function verifySmtp() {
  try {
    await transporter.verify();
    console.log('SMTP OK : connexion au serveur mail établie (', SMTP_HOST, ').');
  } catch (err) {
    console.error(
      'SMTP INDISPONIBLE : les emails ne partiront pas tant que ce problème n\'est pas résolu.\n' +
      "  -> Vérifiez SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASSWORD dans .env\n" +
      "  -> Avec Gmail : utilisez un \"mot de passe d'application\", pas le mot de passe du compte.\n" +
      '  Détail :', err.message
    );
  }
}

// ---------- Auth admin : cookie HttpOnly + session révocable + anti-CSRF ----------
const SESSION_HOURS = 12;   // durée maximale d'une session, même active
const IDLE_MINUTES = 30;    // déconnexion automatique après 30 min sans action réelle de l'admin
const IDLE_ERROR = { code: 'IDLE', error: `Vous avez été déconnecté après ${IDLE_MINUTES} minutes d'inactivité. Entrez à nouveau votre code.` };
const SESSION_COOKIE = 'rdv_admin';
const CSRF_COOKIE = 'rdv_csrf';
const JWT_SECRET = process.env.JWT_SECRET || '';
if (JWT_SECRET.length < 32) console.warn('ATTENTION : JWT_SECRET absent ou trop court (32 caractères minimum recommandés).');
function cookieOpts(req, httpOnly) {
  return { httpOnly, secure: req.secure, sameSite: 'strict', path: '/', maxAge: SESSION_HOURS * 3600 * 1000 };
}
async function createAdminSession(req, res) {
  const jti = crypto.randomBytes(16).toString('hex');
  const csrf = crypto.randomBytes(24).toString('hex');
  await pool.query('INSERT INTO admin_sessions (jti, expires_at, ip) VALUES (?, NOW() + INTERVAL ? HOUR, ?)', [jti, SESSION_HOURS, req.ip]);
  const token = jwt.sign({ role: 'admin', jti, csrf }, JWT_SECRET, { algorithm: 'HS256', expiresIn: `${SESSION_HOURS}h` });
  res.cookie(SESSION_COOKIE, token, cookieOpts(req, true));
  res.cookie(CSRF_COOKIE, csrf, cookieOpts(req, false)); // lisible par la page, renvoyé dans X-CSRF-Token
  pool.query('DELETE FROM admin_sessions WHERE expires_at < NOW() - INTERVAL 1 DAY').catch(() => {});
  return jti;
}
// Vérifie le cookie de session ; renvoie la charge utile, { idle: true } si inactif trop longtemps, ou null
async function readAdminSession(req) {
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  if (!token) return null;
  try {
    const p = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }); // « none » et autres algorithmes refusés
    if (p.role !== 'admin' || !p.jti) return null;
    const [[row]] = await pool.query(
      'SELECT revoked, last_active > NOW() - INTERVAL ? MINUTE AS alive FROM admin_sessions WHERE jti = ? AND expires_at > NOW()', [IDLE_MINUTES, p.jti]);
    if (!row || row.revoked) return null;
    if (!row.alive) {
      await pool.query('UPDATE admin_sessions SET revoked = 1 WHERE jti = ?', [p.jti]);
      onAdminLogout(p.jti); // l'onglet resté ouvert ne reçoit plus les notifications admin
      return { idle: true };
    }
    return p;
  } catch (e) { return null; }
}
// Action réelle de l'admin (modification, ou en-tête X-Admin-Activity envoyé par la page après un clic / une frappe).
// Les actualisations automatiques en arrière-plan ne prolongent pas la session.
async function touchAdminSession(req, p) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.get('X-Admin-Activity') === '1') {
    await pool.query('UPDATE admin_sessions SET last_active = NOW() WHERE jti = ? AND last_active < NOW() - INTERVAL 20 SECOND', [p.jti]);
  }
}
async function requireAdmin(req, res, next) {
  try {
    const p = await readAdminSession(req);
    if (p && p.idle) return res.status(401).json(IDLE_ERROR);
    if (!p) return res.status(401).json({ error: 'Session expirée ou invalide, reconnectez-vous' });
    // Anti-CSRF (double soumission) : toute requête qui modifie quelque chose doit renvoyer le jeton
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const h = String(req.get('X-CSRF-Token') || '');
      if (!h || h !== p.csrf || h !== (req.cookies[CSRF_COOKIE] || '')) return res.status(403).json({ error: 'Requête refusée (protection CSRF). Rechargez la page.' });
    }
    req.admin = p;
    await touchAdminSession(req, p);
    next();
  } catch (e) { next(e); }
}

// 10 codes erronés / 15 min / adresse IP (les connexions réussies ne comptent pas)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  handler: (req, res) => {
    console.warn(`[sécurité] connexion admin bloquée 15 min pour ${req.ip} (trop d'échecs)`);
    res.status(429).json({ error: 'Trop de tentatives : réessayez dans 15 minutes.' });
  },
});
const bookingLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, message: { error: 'Trop de demandes, réessayez plus tard' } });

// ---------- Helpers ----------
async function getSettings() {
  const [rows] = await pool.query('SELECT * FROM settings WHERE id = 1');
  if (rows[0]) { setCancelRules(rows[0]); if (/^\d{2}:\d{2}/.test(String(rows[0].heure_ouverture || ''))) DAY_OPEN = String(rows[0].heure_ouverture).slice(0, 5); }
  return rows[0];
}

// initialise le code admin au premier démarrage si la base ne contient pas encore de hash
async function ensureAdminCode() {
  const settings = await getSettings();
  if (settings && !settings.admin_code_hash) {
    const hash = await bcrypt.hash(process.env.ADMIN_CODE || '0000', 10);
    await pool.query('UPDATE settings SET admin_code_hash = ? WHERE id = 1', [hash]);
    console.log('Code admin initialisé depuis ADMIN_CODE (changez-le si besoin).');
  }
}

function weekdayIndex(dateStr) {
  // dateStr = 'YYYY-MM-DD' ; renvoie 0=Lundi ... 6=Dimanche
  const d = new Date(dateStr + 'T00:00:00');
  return (d.getDay() + 6) % 7;
}
// Date du jour à l'heure du Bénin (UTC+1), pas en UTC : sinon, entre minuit et 1h,
// le serveur considère encore qu'on est la veille.
const APP_TZ = process.env.APP_TZ || 'Africa/Porto-Novo';
// Formateurs créés une seule fois (en créer un à chaque appel coûtait ~8 % du processeur sous charge)
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: APP_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const FMT_HM = new Intl.DateTimeFormat('fr-FR', { timeZone: APP_TZ, hour: '2-digit', minute: '2-digit', hour12: false });
let todayCache = { t: 0, v: '' };
function todayIso() {
  const now = Date.now();
  if (now - todayCache.t > 1000) todayCache = { t: now, v: FMT_DAY.format(new Date(now)) };
  return todayCache.v;
}

// Échappe le texte saisi par les visiteurs avant de l'insérer dans un email HTML
// Civilité : 'M' => « M. » / « Monsieur », 'Mme' => « Mme » / « Madame »
const CIVS = ['M', 'Mme'];
const civAbbr = (c) => (c === 'M' ? 'M.' : c === 'Mme' ? 'Mme' : '');
const withCiv = (c, nom) => [civAbbr(c), nom].filter(Boolean).join(' ');                   // « Mme Koné »
const fullName = (r) => [r && r.prenom, r && r.nom].filter(Boolean).join(' ');             // « Aminata Koné »
const respLabelOf = (r) => withCiv(r && r.civilite, fullName(r));                           // « Mme Aminata Koné »
const salutation = (c, prenom, nom) => (c === 'M' ? `Monsieur ${nom}` : c === 'Mme' ? `Madame ${nom}` : prenom); // « Bonjour Madame Koné »
function escHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// "HH:MM" + durée (minutes) -> "HH:MM:SS" de fin
function addMinutes(hhmm, minutes) {
  const [h, m] = String(hhmm).split(':').map(Number);
  const t = h * 60 + m + Number(minutes);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}:00`;
}
// Verrous par JOUR et par PERSONNE (email, téléphone) : deux réservations sur des jours différents, par des
// personnes différentes, passent en parallèle ; sur un même jour ou pour une même personne, l'une après l'autre.
//  - verrou local en mémoire (par clé) : on attend son tour sans occuper de connexion MySQL ;
//  - verrou MySQL GET_LOCK (par clé) : reste valable si l'application tourne un jour sur plusieurs serveurs ;
//  - clés toujours prises dans le même ordre (triées) : aucun blocage mutuel possible ;
//  - nombre de détenteurs simultanés plafonné sous la taille du pool : le pool ne peut jamais être épuisé.
const POOL_SIZE = Number(process.env.DB_POOL || 15);
const MAX_HOLDERS = Math.max(2, POOL_SIZE - 5);
const keyChains = new Map();
let holders = 0; const holderWaiters = [];
function lockKey(k) {
  let release; const ticket = new Promise((r) => { release = r; });
  const prev = keyChains.get(k) || Promise.resolve();
  const chain = prev.then(() => ticket);
  keyChains.set(k, chain);
  return prev.then(() => () => { release(); if (keyChains.get(k) === chain) keyChains.delete(k); });
}
async function holderSlot() {
  if (holders < MAX_HOLDERS) { holders++; return; }
  await new Promise((r) => holderWaiters.push(r));
  holders++;
}
function holderDone() { holders--; const n = holderWaiters.shift(); if (n) n(); }
function personKeys(email, tel) {
  const t8 = telKey(tel);
  return ['email:' + String(email || '').toLowerCase(), ...(t8.length === 8 ? ['tel:' + t8] : [])];
}
async function withLocks(keys, fn) {
  const sorted = [...new Set(keys)].sort();
  const releases = [];
  try {
    for (const k of sorted) releases.push(await lockKey(k)); // ordre constant => pas d'interblocage
    await holderSlot();
    try {
      const conn = await pool.getConnection();
      try {
        for (const k of sorted) {
          const name = 'rdv:' + crypto.createHash('sha1').update(k).digest('hex').slice(0, 40);
          const [[{ ok }]] = await conn.query('SELECT GET_LOCK(?, 10) AS ok', [name]);
          if (ok !== 1) { const e = new Error('Serveur occupé, réessayez dans un instant.'); e.status = 503; throw e; }
        }
        return await fn(conn);
      } finally {
        await conn.query('SELECT RELEASE_ALL_LOCKS()').catch(() => {});
        conn.release();
      }
    } finally { holderDone(); }
  } finally { releases.reverse().forEach((r) => r()); }
}
// Recherches indexées « même personne » (email OU 8 derniers chiffres du téléphone)
function personWhere(email, tel) {
  const t8 = telKey(tel);
  return t8.length === 8 ? { sql: '(email = ? OR tel8 = ?)', args: [String(email).toLowerCase(), t8] } : { sql: 'email = ?', args: [String(email).toLowerCase()] };
}
// Nombre de demandes qui occupent une place ce jour-là (en attente + acceptées).
// Une demande refusée ou annulée par le client libère sa place.
async function countTaken(conn, date) {
  const [[{ n }]] = await conn.query("SELECT COUNT(*) AS n FROM bookings WHERE date = ? AND status IN ('pending','accepted')", [date]);
  return Number(n);
}

// Cache des réponses publiques (calendrier du mois, créneaux d'un jour) : vidé à CHAQUE changement
// (réservation, annulation, réglage…) via publish('public', …). Les réservations ne l'utilisent jamais :
// elles recalculent tout sous verrou, la justesse ne dépend donc pas du cache.
const PUBLIC_CACHE_MS = 5000;
const publicCache = new Map();
// Le cache garde la réponse déjà convertie en JSON (texte) : pas de reconversion à chaque visiteur
async function cachedPublic(key, compute) {
  const hit = publicCache.get(key);
  if (hit && Date.now() - hit.t < PUBLIC_CACHE_MS) return hit.v;
  const v = Promise.resolve().then(compute).then((x) => JSON.stringify(x));
  publicCache.set(key, { t: Date.now(), v });
  if (publicCache.size > 2000) publicCache.delete(publicCache.keys().next().value);
  try { return await v; } catch (e) { publicCache.delete(key); throw e; }
}
const sendJsonText = (res, txt) => res.type('application/json').send(txt);
// Notification temps réel (branchée sur Socket.IO plus bas) : « quelque chose a changé, rechargez »
let publish = () => {};
let onAdminCodeChanged = () => {};
let onAdminLogout = () => {};

// ---------- Planning : responsables et créneaux (phase 2) ----------
// Fiche responsable (créée si besoin) à partir d'un nom / email
async function ensureResponsable(conn, nom, email) {
  nom = String(nom || '').trim(); email = String(email || '').trim().toLowerCase();
  if (!nom && !email) return null;
  const [found] = await conn.query(
    'SELECT id, prenom, nom, email, civilite, actif FROM responsables WHERE (? <> "" AND LOWER(email) = ?) OR (? = "" AND (nom = ? OR CONCAT_WS(" ", prenom, nom) = ?)) ORDER BY id LIMIT 1',
    [email, email, email, nom, nom]
  );
  if (found.length) return found[0];
  const [ins] = await conn.query('INSERT INTO responsables (nom, email, actif) VALUES (?, ?, TRUE)', [nom || email, email]);
  return { id: ins.insertId, nom: nom || email, email, actif: 1 };
}
// Responsable par défaut (Réglages) : désigné par settings.responsable_id
async function defaultResponsable(conn, settings) {
  if (settings.responsable_id) {
    const [[r]] = await conn.query('SELECT id, prenom, nom, email, civilite, actif FROM responsables WHERE id = ?', [settings.responsable_id]);
    if (r) return r;
  }
  return ensureResponsable(conn, settings.responsable_nom, settings.responsable_email);
}
// Recopie la fiche du responsable par défaut dans les Réglages (nom affiché + email des notifications)
async function syncDefaultToSettings(conn, id) {
  const [[r]] = await conn.query('SELECT id, prenom, nom, email FROM responsables WHERE id = ?', [id]);
  if (!r) return;
  await conn.query('UPDATE settings SET responsable_id = ?, responsable_nom = ?, responsable_email = ?, version = version + 1 WHERE id = 1', [r.id, fullName(r), r.email || '']);
}
// Responsables qui reçoivent ce jour-là : celui de la règle spéciale s'il y en a un, sinon tous les actifs
// (à défaut : le responsable général des Réglages)
async function responsablesForDate(conn, date, settings) {
  // label = nom affiché aux clients avec la civilité (« Mme Koné »)
  const lab = (r) => (r ? [{ ...r, label: respLabelOf(r) }] : []);
  const o = await getOverrideForDate(date, conn);
  if (o && (o.responsable_nom || o.responsable_email)) return lab(await ensureResponsable(conn, o.responsable_nom, o.responsable_email));
  const [rows] = await conn.query('SELECT id, prenom, nom, email, civilite FROM responsables WHERE actif = TRUE ORDER BY id');
  if (rows.length) return rows.map((r) => lab(r)[0]);
  return lab(await defaultResponsable(conn, settings));
}
// Minutes à partir desquelles un créneau est encore réservable (aujourd'hui : maintenant, heure du Bénin)
// Aujourd'hui, horaires des créneaux actifs : l'heure du dernier créneau est passée => journée terminée
// (ce n'est pas « complet » : il n'y a simplement plus d'horaire possible aujourd'hui)
function dayIsOver(date, p) {
  if (!p.grille || date !== todayIso()) return false;
  const min = minStartFor(date);
  return !SL.grid(p).some((t) => t >= min);
}
function minStartFor(date) {
  if (date !== todayIso()) return 0;
  const [h, m] = FMT_HM.format(new Date()).split(':').map(Number);
  return h * 60 + m + 1;
}
async function isDayOpen(date, settings, c = pool) {
  if (date < todayIso()) return false;
  const fermes = (settings.jours_fermes || '').split(',').filter(Boolean).map(Number);
  if (fermes.includes(weekdayIndex(date))) return false;
  return !(await isDateBlocked(date, c));
}
// Créneaux libres d'un jour (respecte jours fermés, périodes bloquées, maximum du jour, responsables)
async function computeFreeSlots(conn, date, settings, { excludeId = 0, ignoreMax = false } = {}) {
  const p = SL.slotParams(settings);
  if (!p.grille || !(await isDayOpen(date, settings, conn))) return { p, slots: [], responsables: [] };
  const eff = effectiveForDate(settings, await getOverrideForDate(date, conn));
  const restant = ignoreMax ? Infinity : eff.max - (await countTaken(conn, date));
  const responsables = await responsablesForDate(conn, date, settings);
  const [bks] = await conn.query(
    "SELECT responsable_id, heure_debut, duree FROM bookings WHERE date = ? AND status IN ('pending','accepted') AND heure_debut IS NOT NULL AND id <> ?",
    [date, excludeId]
  );
  return { p, responsables, slots: SL.freeSlots(p, bks, responsables, { minStart: minStartFor(date), restantJour: restant }) };
}

// ---------- Règles anti-abus et annulation par le client ----------
// Règles d'annulation, réglées par l'admin (Réglages généraux) et relues à chaque lecture des réglages
const CANCEL = { delai: 24, max: 2, jours: 30 }; // annulation jusqu'à « delai » h avant ; « max » annulations sur « jours » jours (0 = sans limite)
function setCancelRules(s) {
  if (s.annul_delai_h != null) CANCEL.delai = Number(s.annul_delai_h);
  if (s.annul_max != null) CANCEL.max = Number(s.annul_max);
  if (s.annul_jours != null) CANCEL.jours = Number(s.annul_jours);
}
const BENIN_OFFSET = '+01:00';    // Bénin : UTC+1 toute l'année (pas d'heure d'été)

// Téléphone comparable : uniquement les 8 derniers chiffres (« +229 01 62… », « 0162… » et « 62… » = même personne)
function telKey(tel) {
  return String(tel || '').replace(/\D/g, '').slice(-8);
}
function samePerson(row, email, tel) {
  return row.email.toLowerCase() === email.toLowerCase() || (telKey(tel).length === 8 && telKey(row.tel) === telKey(tel));
}
// Début du rendez-vous (heure fixée à l'acceptation ; minuit si encore en attente)
let DAY_OPEN = '08:00'; // début de journée (Réglages des créneaux) : sert d'heure de référence aux demandes sans heure
function appointmentStart(booking) {
  const time = booking.heure_debut ? String(booking.heure_debut).slice(0, 5) : DAY_OPEN;
  return new Date(`${booking.date}T${time}:00${BENIN_OFFSET}`);
}
// Peut-on encore annuler en ligne ? Renvoie { ok } ou { ok:false, raison }
// nAnnul : nombre d'annulations récentes de cette personne (limite réglée par l'admin)
function cancelCheck(booking, nAnnul = 0) {
  if (booking.status === 'cancelled') return { ok: false, raison: 'deja_annule' };
  if (booking.status === 'rejected') return { ok: false, raison: 'refuse' };
  const start = appointmentStart(booking);
  if (start.getTime() <= Date.now()) return { ok: false, raison: 'passe' };
  if (CANCEL.max > 0 && nAnnul >= CANCEL.max) return { ok: false, raison: 'limite' };
  if (start.getTime() - Date.now() < CANCEL.delai * 3600 * 1000) return { ok: false, raison: 'trop_tard' };
  return { ok: true, limite: new Date(start.getTime() - CANCEL.delai * 3600 * 1000) };
}
// Adresse publique du site (https://meet.rgzsarl.tech), déduite de la requête (trust proxy activé)
function publicBaseUrl(req) {
  return (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}
// Lien direct vers la demande dans l'espace admin (emails du responsable) : /admin?rdv=<id>
function adminBookingUrl(req, id) {
  return `${publicBaseUrl(req)}/admin?rdv=${encodeURIComponent(id)}`;
}
function adminButtonHtml(url, label) {
  return `${emailButton(url, label)}
        <p style="${EM.font};text-align:center;font-size:12px;line-height:1.5;color:#8A92A6;margin:0">Le lien ouvre l'espace admin directement sur ce rendez-vous (code d'accès demandé si vous n'êtes pas connecté).</p>`;
}
function cancelBlockHtml(url) {
  return `
      <div class="info-box warn">
        <p style="${EM.font};margin:0 0 4px;font-size:15px;line-height:1.5;color:${EM.ink}"><strong style="color:${EM.ink}">Un empêchement ?</strong> Libérez votre place pour quelqu'un d'autre.</p>
        ${emailButton(url, 'Annuler mon rendez-vous', '#C8372B')}
        <p style="${EM.font};margin:6px 0 0;font-size:13px;line-height:1.5;color:${EM.soft};text-align:center">Annulation en ligne possible jusqu'à ${CANCEL.delai} h avant le rendez-vous.<br>Ce lien est personnel : ne le transférez pas.</p>
      </div>`;
}
// Bouton vers le site (nouvelle demande)
function siteButtonHtml(req, label = 'Prendre un nouveau rendez-vous') { return emailButton(publicBaseUrl(req) + '/', label); }
function fmtDateTimeBenin(d) {
  return d.toLocaleString('fr-FR', { timeZone: APP_TZ, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}

async function isDateBlocked(dateStr, c = pool) {
  const [rows] = await c.query(
    'SELECT id FROM blocked_dates WHERE ? BETWEEN date_debut AND date_fin LIMIT 1',
    [dateStr]
  );
  return rows.length > 0;
}

// Renvoie la surcharge (max_par_jour / responsable) applicable à une date donnée,
// si plusieurs périodes se chevauchent, on prend la plus "précise" (la plus courte),
// et à égalité la plus récemment créée.
async function getOverrideForDate(dateStr, c = pool) {
  const [rows] = await c.query(
    `SELECT * FROM date_overrides
     WHERE ? BETWEEN date_debut AND date_fin
     ORDER BY DATEDIFF(date_fin, date_debut) ASC, id DESC
     LIMIT 1`,
    [dateStr]
  );
  return rows[0] || null;
}

// Récupère en une seule requête toutes les surcharges qui touchent une plage de dates
// (utile pour calculer un mois entier sans faire une requête par jour).
async function getOverridesInRange(fromStr, toStr) {
  const [rows] = await pool.query(
    `SELECT * FROM date_overrides WHERE date_debut <= ? AND date_fin >= ? ORDER BY DATEDIFF(date_fin, date_debut) ASC, id DESC`,
    [toStr, fromStr]
  );
  return rows;
}
function pickOverrideForDate(overrides, dateStr) {
  return overrides.find((o) => dateStr >= o.date_debut && dateStr <= o.date_fin) || null;
}
// Valeurs effectives (max / nom responsable / email responsable) pour une date,
// en combinant réglage global + surcharge éventuelle.
function effectiveForDate(settings, override) {
  return {
    max: override && override.max_par_jour != null ? override.max_par_jour : settings.max_par_jour,
    responsable_nom: override && override.responsable_nom ? override.responsable_nom : settings.responsable_nom,
    responsable_email: override && override.responsable_email ? override.responsable_email : settings.responsable_email,
  };
}

// ---------- Routes publiques ----------

// Statut d'un mois entier (pour affichage du calendrier)
app.get('/api/public/month', async (req, res) => {
  try {
    const { year, month } = req.query; // month: 0-11
    if (year === undefined || month === undefined) return res.status(400).json({ error: 'year et month requis' });
    const y = Number(year), m = Number(month);
    if (!Number.isInteger(y) || y < 2000 || y > 2100 || !Number.isInteger(m) || m < 0 || m > 11) return res.status(400).json({ error: 'Mois invalide' });
    return sendJsonText(res, await cachedPublic(`month:${y}-${m}`, () => computeMonth(y, m)));
  } catch (err) {
    if (err.status === 503) return res.status(503).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});
async function computeMonth(y, m) {
  {
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const settings = await getSettings();
    const joursFermes = (settings.jours_fermes || '').split(',').filter(Boolean).map(Number);

    const first = `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const last = `${y}-${String(m + 1).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

    const [counts] = await pool.query(
      `SELECT date, COUNT(*) as n FROM bookings
       WHERE date BETWEEN ? AND ? AND status IN ('pending','accepted')
       GROUP BY date`,
      [first, last]
    );
    const countMap = Object.fromEntries(counts.map((c) => [c.date, c.n]));

    const [blocked] = await pool.query(
      `SELECT date_debut, date_fin FROM blocked_dates WHERE date_debut <= ? AND date_fin >= ?`,
      [last, first]
    );
    const overrides = await getOverridesInRange(first, last);

    // Créneaux choisis par le client : les places du jour = min(maximum restant, créneaux libres × responsables)
    const p = SL.slotParams(settings);
    let monthBookings = [], actifs = [], tous = [];
    if (p.clientHeure) {
      [[monthBookings], [tous]] = await Promise.all([
        pool.query("SELECT date, responsable_id, heure_debut, duree FROM bookings WHERE date BETWEEN ? AND ? AND status IN ('pending','accepted') AND heure_debut IS NOT NULL", [first, last]),
        pool.query('SELECT id, nom, email, actif FROM responsables ORDER BY id'),
      ]);
      actifs = tous.filter((r) => r.actif);
      if (!actifs.length && (settings.responsable_nom || settings.responsable_email)) {
        const g = tous.find((r) => r.id === settings.responsable_id) || tous.find((r) => (settings.responsable_email && r.email && r.email.toLowerCase() === settings.responsable_email.toLowerCase()) || r.nom === settings.responsable_nom);
        actifs = [g || { id: -1, nom: settings.responsable_nom }];
      }
    }
    const respDuJour = (override) => {
      if (override && (override.responsable_nom || override.responsable_email)) {
        const e = (override.responsable_email || '').toLowerCase();
        const r = tous.find((x) => (e && (x.email || '').toLowerCase() === e) || (!e && x.nom === override.responsable_nom));
        return [r || { id: -1, nom: override.responsable_nom || e }];
      }
      return actifs;
    };

    const today = todayIso();
    const days = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const override = pickOverrideForDate(overrides, iso);
      const eff = effectiveForDate(settings, override);
      let status;
      if (iso < today) status = 'passe';
      else if (joursFermes.includes(weekdayIndex(iso))) status = 'ferme';
      else if (blocked.some((b) => iso >= b.date_debut && iso <= b.date_fin)) status = 'ferme';
      else if (dayIsOver(iso, p)) status = 'termine';
      else {
        const n = countMap[iso] || 0;
        status = n >= eff.max ? 'complet' : 'disponible';
      }
      let restant = Math.max(0, eff.max - (countMap[iso] || 0));
      if (p.clientHeure && status === 'disponible') {
        const fs = SL.freeSlots(p, monthBookings.filter((b) => b.date === iso), respDuJour(override), { minStart: minStartFor(iso), restantJour: restant });
        restant = Math.min(restant, fs.reduce((t, x) => t + x.libres, 0));
        if (restant === 0) status = 'complet';
      }
      days.push({
        date: iso,
        status,
        max: eff.max,
        restant,
        surcharge: !!override,
      });
    }
    return { days, maxParJour: settings.max_par_jour, choixHeure: p.clientHeure, choixResp: p.clientResp,
      annul: { delai: Number(settings.annul_delai_h ?? 24), max: Number(settings.annul_max ?? 2), jours: Number(settings.annul_jours ?? 30) } };
  }
}

// Créneaux libres d'un jour (visiteurs) : uniquement des heures et, si autorisé, le prénom des responsables
app.get('/api/public/slots', asyncHandler(async (req, res) => {
  const date = String(req.query.date || '');
  if (!V.isIsoDate(date)) return res.status(400).json({ error: 'Date invalide' });
  sendJsonText(res, await cachedPublic('slots:' + date, async () => {
    const settings = await getSettings();
    const p = SL.slotParams(settings);
    if (!p.clientHeure) {
      // Le visiteur choisit seulement le jour… et, si autorisé, son responsable parmi ceux du jour
      if (!p.clientResp || !(await isDayOpen(date, settings))) return { mode: { heure: false, responsable: false }, slots: [] };
      const rs = (await responsablesForDate(pool, date, settings)).filter((r) => r.id > 0);
      return { mode: { heure: false, responsable: rs.length > 1 }, slots: [], responsables: rs.map((r) => ({ id: r.id, nom: r.label || r.nom })) };
    }
    const { slots } = await computeFreeSlots(pool, date, settings);
    return {
      mode: { heure: true, responsable: p.clientResp, duree: p.duree },
      slots: slots.map((x) => ({ heure: x.heure, libres: x.libres, ...(p.clientResp ? { responsables: x.responsables } : {}) })),
    };
  }));
}));

// Créer une demande de rendez-vous
app.post('/api/bookings', bookingLimiter, async (req, res) => {
  try {
    const clean = (v) => String(v ?? '').trim();
    const date = clean(req.body.date), nom = clean(req.body.nom), prenom = clean(req.body.prenom), tel = clean(req.body.tel), email = clean(req.body.email).toLowerCase();
    const civilite = clean(req.body.civilite);
    // Anti-robot : champ invisible « site_web » que seuls les robots remplissent
    if (clean(req.body.site_web)) { console.warn(`[sécurité] demande de robot ignorée depuis ${req.ip}`); return res.status(400).json({ error: 'Demande refusée.' }); }
    if (!date || !nom || !prenom || !tel || !email) return res.status(400).json({ error: 'Merci de remplir tous les champs.' });
    if (!CIVS.includes(civilite)) return res.status(400).json({ error: 'Merci de choisir Monsieur ou Madame.' });
    if (!V.isIsoDate(date)) return res.status(400).json({ error: 'Date invalide' }); // refuse aussi 2028-13-45 ou 2027-02-30
    if (nom.length > 80 || prenom.length > 80) return res.status(400).json({ error: 'Nom ou prénom trop long (80 caractères max).' });
    if (!/^[+0-9 ().-]{6,25}$/.test(tel)) return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
    if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Adresse email invalide.' });
    if (date < todayIso()) return res.status(400).json({ error: 'Date passée' });

    const settings = await getSettings();
    const joursFermes = (settings.jours_fermes || '').split(',').filter(Boolean).map(Number);
    if (joursFermes.includes(weekdayIndex(date))) return res.status(409).json({ error: 'Jour fermé' });
    if (await isDateBlocked(date)) return res.status(409).json({ error: 'Date indisponible' });

    if (dayIsOver(date, SL.slotParams(settings))) return res.status(409).json({ code: 'JOUR_TERMINE', error: 'La journée d’aujourd’hui est terminée : il n’y a plus d’horaire possible. Choisissez un autre jour.' });

    const override = await getOverrideForDate(date);
    const eff = effectiveForDate(settings, override);

    // Verrous : ce jour-là + cette personne (voir withLocks). Tout ce qui suit passe par « conn ».
    let result, assigned = null, heureChoisie = null;
    const cancelToken = crypto.randomBytes(32).toString('hex');
    const pw = personWhere(email, tel);
    const done = await withLocks(['date:' + date, ...personKeys(email, tel)], async (conn) => {
        // Règle 1 : une seule demande active (en attente ou acceptée, à venir) par personne (email OU téléphone)
        const [[active]] = await conn.query(
          `SELECT date FROM bookings WHERE ${pw.sql} AND status IN ('pending','accepted') AND date >= ? LIMIT 1`,
          [...pw.args, todayIso()]
        );
        if (active) {
          return res.status(409).json({
            code: 'DEJA_UNE_DEMANDE',
            error: `Vous avez déjà une demande en cours pour le ${formatDate(active.date)}. Une seule demande à la fois : annulez-la avec le lien reçu par email, ou attendez qu'elle soit passée ou refusée.`,
          });
        }
        // Règle 1 bis : déjà refusé (ou déjà accepté) pour CE jour -> pas de nouvelle demande ce jour-là
        // (évite de harceler en redemandant, même sous un autre nom, le jour où l'on a été refusé)
        const [[dejaCeJour]] = await conn.query(
          `SELECT status FROM bookings WHERE date = ? AND ${pw.sql} AND status IN ('rejected','accepted') LIMIT 1`,
          [date, ...pw.args]
        );
        if (dejaCeJour) {
          return res.status(409).json({
            code: 'DEJA_TRAITE_CE_JOUR',
            error: dejaCeJour.status === 'rejected'
              ? `Votre demande pour le ${formatDate(date)} n'a pas été retenue : il n'est pas possible de redemander ce jour-là. Merci de choisir une autre date.`
              : `Vous avez déjà un rendez-vous confirmé le ${formatDate(date)}.`,
          });
        }
        // Règle 2 : trop d'annulations récentes -> plus de réservation en ligne
        const [[{ nAnnul }]] = await conn.query(
          `SELECT COUNT(*) nAnnul FROM bookings WHERE ${pw.sql} AND status = 'cancelled' AND cancelled_at >= NOW() - INTERVAL ? DAY`,
          [...pw.args, CANCEL.jours]
        );
        if (CANCEL.max > 0 && Number(nAnnul) >= CANCEL.max) {
          return res.status(409).json({
            code: 'TROP_ANNULATIONS',
            error: `Vous avez annulé ${CANCEL.max} rendez-vous ces ${CANCEL.jours} derniers jours : la réservation en ligne est suspendue. Contactez-nous pour prendre un nouveau rendez-vous.`,
          });
        }
        // Règle 3 : places disponibles ce jour-là
        if ((await countTaken(conn, date)) >= eff.max) return res.status(409).json({ error: 'Journée complète' });
        // Règle 4 (le client choisit son heure) : le créneau doit être libre, pour le responsable choisi ou pour au moins un
        const sp = SL.slotParams(settings);
        let heure = null, respId = null;
        if (sp.clientHeure) {
          heure = clean(req.body.heure).slice(0, 5);
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(heure)) return res.status(400).json({ error: 'Choisissez une heure de rendez-vous.' });
          const { slots } = await computeFreeSlots(conn, date, settings);
          const slot = slots.find((x) => x.heure === heure);
          const wanted = sp.clientResp && req.body.responsable_id ? Number(req.body.responsable_id) : null;
          const pris = () => res.status(409).json({ code: 'CRENEAU_PRIS', error: `Ce créneau (${heure}) vient d'être réservé. Choisissez un autre horaire ci-dessous.`, slots: slots.map((x) => ({ heure: x.heure, libres: x.libres, ...(sp.clientResp ? { responsables: x.responsables } : {}) })) });
          if (!slot) return pris();
          if (wanted) {
            if (!slot.responsables.some((r) => r.id === wanted)) return pris();
            respId = wanted;
          } else {
            // Attribution automatique : le responsable libre qui a le moins de rendez-vous ce jour-là
            const [charge] = await conn.query("SELECT responsable_id, COUNT(*) n FROM bookings WHERE date = ? AND status IN ('pending','accepted') GROUP BY responsable_id", [date]);
            const n = Object.fromEntries(charge.map((c) => [c.responsable_id, Number(c.n)]));
            respId = [...slot.responsables].sort((a, b) => (n[a.id] || 0) - (n[b.id] || 0) || a.id - b.id)[0].id;
          }
          if (respId < 0) return res.status(503).json({ error: 'Aucun responsable configuré : réservation impossible pour le moment.' });
        } else if (sp.clientResp && req.body.responsable_id) {
          // Sans heure, mais le visiteur a choisi son responsable : il doit recevoir ce jour-là
          const wanted = Number(req.body.responsable_id);
          const rs = await responsablesForDate(conn, date, settings);
          if (!rs.some((r) => r.id === wanted)) return res.status(409).json({ error: 'Ce responsable ne reçoit pas ce jour-là. Choisissez-en un autre.' });
          respId = wanted;
        }
        try {
          [result] = await conn.query(
            'INSERT INTO bookings (date, nom, prenom, tel, email, civilite, status, cancel_token, heure_debut, duree, responsable_id) VALUES (?, ?, ?, ?, ?, ?, "pending", ?, ?, ?, ?)',
            [date, nom, prenom, tel, email, civilite, cancelToken, heure, heure ? sp.duree : null, respId]
          );
        } catch (e) {
          // Garde-fou en base (unicité responsable + date + heure) : ne devrait jamais arriver grâce au verrou
          if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ code: 'CRENEAU_PRIS', error: `Ce créneau (${heure}) vient d'être réservé. Choisissez un autre horaire.` });
          throw e;
        }
        if (respId) [[assigned]] = await conn.query('SELECT prenom, nom, email, civilite FROM responsables WHERE id = ?', [respId]);
        heureChoisie = heure;
        return true;
    });
    if (done !== true) return; // une réponse d'erreur a déjà été envoyée dans le bloc verrouillé
    publish('public', 'planning'); publish('admin', 'bookings');
    const cancelUrl = `${publicBaseUrl(req)}/annuler/${cancelToken}`;

    const dateLabel = formatDate(date);
    // Versions échappées pour les emails HTML (le texte brut garde les valeurs telles quelles)
    const h = { nom: escHtml(nom), prenom: escHtml(prenom), tel: escHtml(tel), email: escHtml(email) };
    const client = withCiv(civilite, `${prenom} ${nom}`);             // « Mme Aïcha Koné »
    const bonjour = salutation(civilite, prenom, nom);                // « Madame Koné »
    const respLabel = assigned ? respLabelOf(assigned) : '';

    // Email automatique au responsable : celui attribué au créneau, sinon celui du jour (règle spéciale), sinon le général
    const notifEmail = (assigned && assigned.email) || eff.responsable_email;
    const quand = heureChoisie ? `${dateLabel} à ${heureChoisie}` : dateLabel;
    let responsableMail = { ok: false, error: 'Aucun responsable renseigné pour cette date' };
    if (notifEmail) {
      const htmlContent = htmlTemplate('Nouvelle demande de rendez-vous', `
        <h2>🔔 Nouvelle demande de rendez-vous</h2>
        ${assigned ? `<p>Bonjour <strong>${escHtml(salutation(assigned.civilite, fullName(assigned), assigned.nom))}</strong>,</p>` : ''}
        <p>Une nouvelle demande de rendez-vous a été enregistrée et nécessite votre attention.</p>
        <div class="info-box">
          <div class="info-row"><span class="info-label">Date :</span><span class="info-value"><strong>${quand}</strong></span></div>${assigned ? `<div class="info-row"><span class="info-label">Responsable :</span><span class="info-value">${escHtml(respLabel)}</span></div>` : ''}
          <div class="info-row"><span class="info-label">Client :</span><span class="info-value">${escHtml(client)}</span></div>
          <div class="info-row"><span class="info-label">Téléphone :</span><span class="info-value">${h.tel}</span></div>
          <div class="info-row"><span class="info-label">Email :</span><span class="info-value">${h.email}</span></div>
        </div>
        ${adminButtonHtml(adminBookingUrl(req, result.insertId), '✅ Accepter ou refuser cette demande')}
      `);
      responsableMail = { ok: queueMail(
        notifEmail,
        `Nouvelle demande de rendez-vous - ${quand}`,
        htmlContent,
        `${assigned ? `Bonjour ${salutation(assigned.civilite, fullName(assigned), assigned.nom)},\n\n` : ''}Une nouvelle demande a été enregistrée.\n\nDate : ${quand}${assigned ? `\nResponsable : ${respLabel}` : ''}\nClient : ${client}\nTéléphone : ${tel}\nEmail : ${email}\n\nAccepter ou refuser cette demande : ${adminBookingUrl(req, result.insertId)}`
      ) };
    } else {
      console.warn(`Aucun email responsable configuré pour le ${dateLabel} (ni surcharge ni réglage global) : notification non envoyée.`);
    }
    // Accusé de réception au client
    const clientHtml = htmlTemplate('Demande de rendez-vous reçue', `
      <h2>✅ Votre demande a bien été enregistrée</h2>
      <p>Bonjour <strong>${escHtml(bonjour)}</strong>,</p>
      <p>Nous avons bien reçu votre demande de rendez-vous. Elle est <strong>en attente de confirmation</strong> : vous recevrez un email dès qu'elle sera acceptée ou refusée.</p>
      <div class="info-box">
        <div class="info-row"><span class="info-label">Date :</span><span class="info-value">${dateLabel}</span></div>
        ${heureChoisie ? `<div class="info-row"><span class="info-label">Heure :</span><span class="info-value">${heureChoisie}</span></div>` : ''}
        ${respLabel ? `<div class="info-row"><span class="info-label">Responsable :</span><span class="info-value">${escHtml(respLabel)}</span></div>` : ''}
        <div class="info-row"><span class="info-label">Au nom de :</span><span class="info-value">${escHtml(client)}</span></div>
        <div class="info-row"><span class="info-label">Statut :</span><span class="info-value"><span style="color:#B87400">⏳ En attente de confirmation</span></span></div>
      </div>
      ${cancelBlockHtml(cancelUrl)}
      <p>Merci de votre confiance.</p>
    `);
    const clientMail = { ok: queueMail(
      email,
      `Demande de rendez-vous reçue - ${quand}`,
      clientHtml,
      `Bonjour ${bonjour},\n\nVotre demande de rendez-vous pour le ${quand}${respLabel ? ` avec ${respLabel}` : ''} a bien été enregistrée et est en attente de confirmation.\nVous recevrez un email dès qu'elle sera acceptée ou refusée.\n\nUn empêchement ? Annulez en ligne (jusqu'à ${CANCEL.delai} h avant) : ${cancelUrl}\n\nMerci.`
    ) };

    res.status(201).json({
      id: result.insertId, date, civilite, nom, prenom, tel, email, status: 'pending',
      heure: heureChoisie, responsable: assigned ? respLabel : null,
      emailClientEnvoye: clientMail.ok,
      emailResponsableEnvoye: responsableMail.ok,
    });
  } catch (err) {
    if (err.status === 503) return res.status(503).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Auth admin ----------
app.post('/api/admin/login', loginLimiter, async (req, res) => {
  try {
    // String() : un code envoyé comme nombre (ex: 1234) faisait planter bcrypt -> "Erreur serveur"
    const code = req.body && req.body.code != null ? String(req.body.code).trim() : '';
    if (!code) return res.status(400).json({ error: 'Code requis' });
    const settings = await getSettings();
    if (!settings) return res.status(500).json({ error: 'Table settings vide : rejouez backend/db/schema.sql' });
    if (code.length > 128) return res.status(400).json({ error: 'Code incorrect' });
    const ok = settings.admin_code_hash && (await bcrypt.compare(code, settings.admin_code_hash));
    if (!ok) {
      console.warn(`[sécurité] code admin erroné depuis ${req.ip}`);
      return res.status(401).json({ error: 'Code incorrect' });
    }
    await createAdminSession(req, res);
    console.log(`[sécurité] connexion admin réussie depuis ${req.ip}`);
    res.json({ ok: true });
  } catch (err) {
    if (err.status === 503) return res.status(503).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Session en cours ? (la page ne peut pas lire le cookie HttpOnly)
app.get('/api/admin/session', asyncHandler(async (req, res) => {
  const p = await readAdminSession(req);
  if (p && p.idle) return res.status(401).json(IDLE_ERROR);
  if (!p) return res.status(401).json({ error: 'Non connecté' });
  await touchAdminSession(req, p);
  res.json({ ok: true, idleMinutes: IDLE_MINUTES });
}));

// ---------- Routes admin (protégées) ----------
app.use('/api/admin', requireAdmin);

// Déconnexion : la session est révoquée côté serveur (le cookie seul ne suffit plus)
app.post('/api/admin/logout', asyncHandler(async (req, res) => {
  await pool.query('UPDATE admin_sessions SET revoked = 1 WHERE jti = ?', [req.admin.jti]);
  onAdminLogout(req.admin.jti);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.clearCookie(CSRF_COOKIE, { path: '/' });
  res.json({ ok: true });
}));

// Réglages généraux. Le « responsable par défaut » est une fiche de la liste des responsables
// (settings.responsable_id) : le modifier ici modifie sa fiche, et inversement.
app.get('/api/admin/settings', asyncHandler(async (req, res) => {
  const s = await getSettings();
  delete s.admin_code_hash;
  const g = (s.responsable_id || s.responsable_nom || s.responsable_email) ? await defaultResponsable(pool, s) : null;
  if (g && g.id !== s.responsable_id) await pool.query('UPDATE settings SET responsable_id = ? WHERE id = 1', [g.id]);
  res.json({ ...s, responsable_id: g ? g.id : null,
    general: g ? { id: g.id, civilite: g.civilite || '', prenom: g.prenom || '', nom: g.nom || '', email: g.email || '' } : null });
}));

app.put('/api/admin/settings', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const version = Number(body.version);
  if (!Number.isInteger(version)) return res.status(400).json({ error: 'Version manquante : rechargez la page.' });
  // Responsable par défaut (nouvelle page) : civilité, prénom, nom, email de sa fiche
  let gen = null;
  if (body.general && typeof body.general === 'object') {
    const gid = V.validId(body.general.id);
    const vr = validResp(body.general, !gid);
    if (vr.error) return res.status(400).json({ error: vr.error });
    gen = { id: gid, ...vr.value };
  }
  const v = V.validateSettings(gen ? { ...body, responsable_nom: fullName(gen), responsable_email: gen.email } : body);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const { responsable_nom, responsable_email, max_par_jour, jours_fermes } = v.value;
  const annulCols = ['annul_max', 'annul_jours', 'annul_delai_h'].filter((k) => k in v.value);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[cur]] = await conn.query('SELECT version FROM settings WHERE id = 1 FOR UPDATE');
    if (!cur || cur.version !== version) {
      await conn.rollback();
      return res.status(409).json({ code: 'VERSION', error: 'Ces réglages viennent d’être modifiés par un autre administrateur. La page a été mise à jour : vérifiez puis recommencez.' });
    }
    let respId = null;
    if (gen) {
      if (gen.id) {
        const [[ex]] = await conn.query('SELECT id FROM responsables WHERE id = ?', [gen.id]);
        if (ex) respId = ex.id;
      }
      if (!respId && gen.email) {
        const [[byMail]] = await conn.query('SELECT id FROM responsables WHERE LOWER(email) = ? ORDER BY id LIMIT 1', [gen.email]);
        if (byMail) respId = byMail.id;
      }
      if (gen.email) {
        const [[dup]] = await conn.query('SELECT id FROM responsables WHERE LOWER(email) = ? AND id <> ?', [gen.email, respId || 0]);
        if (dup) { await conn.rollback(); return res.status(409).json({ error: 'Un autre responsable utilise déjà cet email.' }); }
      }
      if (respId) {
        await conn.query('UPDATE responsables SET prenom = ?, nom = ?, email = ?, civilite = COALESCE(?, civilite), actif = TRUE, version = version + 1 WHERE id = ?',
          [gen.prenom, gen.nom, gen.email, gen.civilite, respId]);
      } else {
        respId = (await conn.query('INSERT INTO responsables (prenom, nom, email, civilite, actif) VALUES (?, ?, ?, ?, TRUE)', [gen.prenom, gen.nom, gen.email, gen.civilite]))[0].insertId;
      }
    }
    await conn.query(
      `UPDATE settings SET responsable_nom=?, responsable_email=?, max_par_jour=?, jours_fermes=?${gen ? ', responsable_id=?' : ''}${annulCols.map((k) => `, ${k}=?`).join('')}, version = version + 1 WHERE id=1`,
      [responsable_nom, responsable_email, max_par_jour, jours_fermes, ...(gen ? [respId] : []), ...annulCols.map((k) => v.value[k])]
    );
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  await getSettings(); // règles d'annulation prises en compte tout de suite
  publish('public', 'planning'); publish('admin', 'settings'); publish('admin', 'responsables');
  res.json({ ok: true, ...v.value });
}));

app.post('/api/admin/change-code', asyncHandler(async (req, res) => {
  const currentCode = String(req.body.currentCode ?? '').trim();
  const newCode = String(req.body.newCode ?? '').trim();
  // Le code actuel est exigé : une session restée ouverte ne suffit pas pour changer le code
  const s = await getSettings();
  if (!currentCode || !(s.admin_code_hash && (await bcrypt.compare(currentCode, s.admin_code_hash)))) {
    return res.status(400).json({ error: 'Code actuel incorrect' });
  }
  if (newCode.length < 8) return res.status(400).json({ error: 'Nouveau code trop court (8 caractères minimum)' });
  if (newCode.length > 128) return res.status(400).json({ error: 'Nouveau code trop long (128 caractères maximum)' });
  const hash = await bcrypt.hash(newCode, 12);
  await pool.query('UPDATE settings SET admin_code_hash=? WHERE id=1', [hash]);
  // Toutes les AUTRES sessions admin sont déconnectées
  await pool.query('UPDATE admin_sessions SET revoked = 1 WHERE jti <> ?', [req.admin.jti]);
  console.log(`[sécurité] code admin modifié depuis ${req.ip} : autres sessions déconnectées`);
  onAdminCodeChanged(req.admin.jti);
  res.json({ ok: true });
}));

// Liste des rendez-vous avec filtres (date précise, plage, statut)
app.get('/api/admin/bookings', asyncHandler(async (req, res) => {
  const { date, from, to, status } = req.query;
  for (const d of [date, from, to]) if (d && !V.isIsoDate(String(d))) return res.status(400).json({ error: 'Date de filtre invalide' });
  if (status && !['pending', 'accepted', 'rejected', 'cancelled'].includes(String(status))) return res.status(400).json({ error: 'Statut de filtre invalide' });
  let sql = 'SELECT * FROM bookings WHERE 1=1';
  const params = [];
  if (date) { sql += ' AND date = ?'; params.push(date); }
  if (from) { sql += ' AND date >= ?'; params.push(from); }
  if (to) { sql += ' AND date <= ?'; params.push(to); }
  if (status) { sql += ' AND status = ?'; params.push(status); }
  sql += ' ORDER BY date ASC, created_at ASC';
  const [rows] = await pool.query(sql, params);
  res.json(rows);
}));

// Accepter / refuser un rendez-vous
app.patch('/api/admin/bookings/:id', asyncHandler(async (req, res) => {
  const { status, heure_debut, duree, responsable_id } = req.body;
  if (!['accepted', 'rejected'].includes(status)) return res.status(400).json({ error: 'Statut invalide' });
  const [[booking]] = await pool.query('SELECT * FROM bookings WHERE id = ?', [req.params.id]);
  if (!booking) return res.status(404).json({ error: 'Introuvable' });
  if (booking.status === 'cancelled') {
    return res.status(409).json({ error: 'Ce rendez-vous a été annulé par le client : il ne peut plus être accepté ni refusé.' });
  }

  // Une demande refusée ne compte plus dans les places : la ré-accepter ne doit pas faire dépasser le maximum
  if (status === 'accepted' && booking.status === 'rejected') {
    const eff = effectiveForDate(await getSettings(), await getOverrideForDate(booking.date));
    if ((await countTaken(pool, booking.date)) >= eff.max) {
      return res.status(409).json({ error: 'Journée complète : impossible de ré-accepter cette demande sans dépasser le maximum.' });
    }
  }

  // Initialiser les variables pour le responsable
  let finalResponsableId = null;
  let finalResponsableNom = null;
  let finalResponsableEmail = null;

  if (status === 'accepted') {
    // Validation des champs de créneau
    if (!heure_debut || !duree) {
      return res.status(400).json({ error: 'Heure de début et durée requis pour accepter un rendez-vous' });
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(heure_debut))) {
      return res.status(400).json({ error: 'Heure de début invalide (format attendu : 09:30).' });
    }
    const dureeMin = Number(duree);
    if (!Number.isInteger(dureeMin) || dureeMin < 5 || dureeMin > 480) {
      return res.status(400).json({ error: 'Durée invalide : un nombre de minutes entre 5 et 480.' });
    }
    if (appointmentStart({ date: booking.date, heure_debut }).getTime() <= Date.now()) {
      return res.status(400).json({ error: 'Cette heure est déjà passée : choisissez une heure à venir.' });
    }

    // Détecter automatiquement le responsable depuis date_overrides si non spécifié
    finalResponsableId = responsable_id || null;
    
    if (!finalResponsableId) {
      // Chercher une règle de surcharge pour cette date
      console.log(`Recherche override pour date: ${booking.date}`);
      const [overrides] = await pool.query(
        'SELECT responsable_nom, responsable_email FROM date_overrides WHERE date_debut <= ? AND date_fin >= ? AND responsable_nom IS NOT NULL AND responsable_nom != ""',
        [booking.date, booking.date]
      );
      console.log('Overrides trouvés:', overrides);
      
      if (overrides && overrides.length > 0) {
        const override = overrides[0];
        console.log('Override utilisé:', override);
        
        // Chercher le responsable correspondant par email exact (priorité)
        let existingResp = null;
        if (override.responsable_email) {
          const [respByEmail] = await pool.query(
            'SELECT id, nom, email FROM responsables WHERE email = ? LIMIT 1',
            [override.responsable_email]
          );
          if (respByEmail.length > 0) {
            existingResp = respByEmail[0];
            console.log('Responsable trouvé par email:', existingResp);
          }
        }
        
        // Si pas trouvé par email, chercher par nom exact
        if (!existingResp) {
          const [respByName] = await pool.query(
            'SELECT id, nom, email FROM responsables WHERE nom = ? LIMIT 1',
            [override.responsable_nom]
          );
          if (respByName.length > 0) {
            existingResp = respByName[0];
            console.log('Responsable trouvé par nom:', existingResp);
          }
        }
        
        if (existingResp) {
          finalResponsableId = existingResp.id;
          finalResponsableNom = existingResp.nom;
          finalResponsableEmail = existingResp.email;
          console.log('Responsable existant utilisé:', finalResponsableId);
        } else {
          // Créer le responsable depuis date_overrides
          const [result] = await pool.query(
            'INSERT INTO responsables (nom, email, actif) VALUES (?, ?, TRUE)',
            [override.responsable_nom, override.responsable_email || '']
          );
          finalResponsableId = result.insertId;
          finalResponsableNom = override.responsable_nom;
          finalResponsableEmail = override.responsable_email;
          console.log('Nouveau responsable créé:', finalResponsableId);
        }
      }
    }
    
    // Toujours aucun responsable (ni choisi, ni règle spéciale) : on prend le responsable général.
    // Sinon l'email du client n'indique personne ET aucun conflit d'horaire n'est vérifié.
    if (!finalResponsableId) {
      const s = await getSettings();
      if (s && (s.responsable_id || s.responsable_email || s.responsable_nom)) {
        const dr = await defaultResponsable(pool, s);
        const found = dr ? [dr] : [];
        if (found.length) {
          ({ id: finalResponsableId, nom: finalResponsableNom, email: finalResponsableEmail } = found[0]);
        } else if (s.responsable_nom) {
          const [ins] = await pool.query('INSERT INTO responsables (nom, email, actif) VALUES (?, ?, TRUE)', [s.responsable_nom, s.responsable_email || '']);
          finalResponsableId = ins.insertId; finalResponsableNom = s.responsable_nom; finalResponsableEmail = s.responsable_email;
        }
      }
    }

    // Récupérer les infos du responsable final
    if (finalResponsableId && !finalResponsableNom) {
      const [[resp]] = await pool.query('SELECT nom, email FROM responsables WHERE id = ?', [finalResponsableId]);
      if (resp) {
        finalResponsableNom = resp.nom;
        finalResponsableEmail = resp.email;
      }
    }
    
    // Zone critique sous verrou : deux acceptations simultanées ne peuvent plus créer de chevauchement
    const conflit = await withLocks(['date:' + booking.date], async (conn) => {
    if (booking.status === 'rejected') { // ré-acceptation : place encore libre ?
      const effR = effectiveForDate(await getSettings(), await getOverrideForDate(booking.date, conn));
      if ((await countTaken(conn, booking.date)) >= effR.max) return 'Journée complète : impossible de ré-accepter cette demande sans dépasser le maximum.';
    }
    // Vérification des conflits d'agenda pour le même responsable
    const sett = await getSettings();
    const sp = SL.slotParams(sett);
    const debutMin = SL.toMin(String(heure_debut).slice(0, 5));
    if (sp.active) {
      const horsHoraires = SL.withinHours(sp, debutMin, dureeMin);
      if (horsHoraires) return `Horaire impossible : ${horsHoraires}. Modifiez l'heure ou les paramètres des créneaux.`;
    }
    if (finalResponsableId) {
      // Séparation active : les demandes en attente qui ont déjà un créneau comptent aussi, écart compris.
      // Séparation inactive : comportement d'origine (rendez-vous acceptés, sans écart).
      const [autres] = await conn.query(
        `SELECT heure_debut, duree FROM bookings
         WHERE id <> ? AND date = ? AND responsable_id = ? AND heure_debut IS NOT NULL AND duree IS NOT NULL
         AND status IN (${sp.active ? "'pending','accepted'" : "'accepted'"})`,
        [req.params.id, booking.date, finalResponsableId]
      );
      const ecart = sp.active ? sp.ecart : 0;
      const gene = autres.find((x) => SL.clash(debutMin, dureeMin, SL.toMin(x.heure_debut), Number(x.duree), ecart));
      if (gene) {
        const g = String(gene.heure_debut).slice(0, 5);
        return `Conflit d'agenda détecté : ce responsable a déjà un rendez-vous à ${g} (${gene.duree} min)${ecart ? ` et l'écart minimum est de ${ecart} min` : ''}.`;
      }
    }
    // Mise à jour conditionnelle : la demande ne doit pas avoir été annulée entre-temps
    const [upd] = await conn.query(
      "UPDATE bookings SET status = ?, heure_debut = ?, duree = ?, responsable_id = ? WHERE id = ? AND status IN ('pending','rejected','accepted')",
      [status, heure_debut, duree, finalResponsableId, req.params.id]
    );
    if (upd.affectedRows === 0) return 'Cette demande vient d\'être annulée par le client.';
    return null;
    });
    if (conflit) return res.status(409).json({ error: conflit });
  } else {
    await pool.query('UPDATE bookings SET status = ? WHERE id = ?', [status, req.params.id]);
  }

  publish('public', 'planning'); publish('admin', 'bookings');
  const dateLabel = formatDate(booking.date);
  const hb = { nom: escHtml(booking.nom), prenom: escHtml(booking.prenom), tel: escHtml(booking.tel), email: escHtml(booking.email) };
  const bonjour = salutation(booking.civilite, booking.prenom, booking.nom), clientLabel = withCiv(booking.civilite, `${booking.prenom} ${booking.nom}`);
  const subject = status === 'accepted' ? `Rendez-vous confirmé - ${dateLabel}` : `Rendez-vous refusé - ${dateLabel}`;
  
  // Récupérer les infos du responsable final
  let responsableInfo = '';
  let responsableNom = '';
  if (status === 'accepted' && finalResponsableId) {
    const [[resp]] = await pool.query('SELECT prenom, nom, email, civilite FROM responsables WHERE id = ?', [finalResponsableId]);
    if (resp) {
      responsableNom = respLabelOf(resp);
      responsableInfo = `<div class="info-row"><span class="info-label">Responsable :</span><span class="info-value">${escHtml(responsableNom)}</span></div>`;
    }
  }
  
  let htmlContent, textContent;
  if (status === 'accepted') {
    const heureLabel = heure_debut ? heure_debut.substring(0, 5) : '';
    const dureeLabel = duree ? `${duree} min` : '';
    
    htmlContent = htmlTemplate('Rendez-vous confirmé', `
      <h2>✅ Votre rendez-vous est confirmé</h2>
      <p>Bonjour <strong>${escHtml(bonjour)}</strong>,</p>
      <p>Nous avons le plaisir de vous confirmer votre rendez-vous prévu le <strong>${dateLabel}</strong>.</p>
      <div class="info-box">
        <div class="info-row"><span class="info-label">Date :</span><span class="info-value">${dateLabel}</span></div>
        ${heureLabel ? `<div class="info-row"><span class="info-label">Heure :</span><span class="info-value">${heureLabel}</span></div>` : ''}
        ${dureeLabel ? `<div class="info-row"><span class="info-label">Durée :</span><span class="info-value">${dureeLabel}</span></div>` : ''}
        ${responsableInfo}
        <div class="info-row"><span class="info-label">Statut :</span><span class="info-value"><span style="color:#14945A">✔ Confirmé</span></span></div>
      </div>
      ${booking.cancel_token ? cancelBlockHtml(`${publicBaseUrl(req)}/annuler/${booking.cancel_token}`) : ''}
      <p>Nous vous remercions de votre confiance et nous attendons avec plaisir.</p>
      <p>À très bientôt !</p>
    `);
    textContent = `Bonjour ${bonjour},\n\nVotre rendez-vous du ${dateLabel}${heureLabel ? ` à ${heureLabel}` : ''}${dureeLabel ? ` (${dureeLabel})` : ''}${responsableNom ? ` avec ${responsableNom}` : ''} est confirmé. À bientôt.${booking.cancel_token ? `\n\nUn empêchement ? Annulez en ligne (jusqu'à ${CANCEL.delai} h avant) : ${publicBaseUrl(req)}/annuler/${booking.cancel_token}` : ''}`;
    
    // Envoyer un email à l'administrateur avec les données finales
    const effJour = effectiveForDate(await getSettings(), await getOverrideForDate(booking.date));
    if (effJour.responsable_email) {
      const adminHtml = htmlTemplate('Nouveau rendez-vous accepté', `
        <h2>📅 Nouveau rendez-vous accepté</h2>
        <p>Un rendez-vous a été accepté avec les détails suivants :</p>
        <div class="info-box">
          <div class="info-row"><span class="info-label">Client :</span><span class="info-value">${escHtml(clientLabel)}</span></div>
          <div class="info-row"><span class="info-label">Téléphone :</span><span class="info-value">${hb.tel}</span></div>
          <div class="info-row"><span class="info-label">Email :</span><span class="info-value">${hb.email}</span></div>
          <div class="info-row"><span class="info-label">Date :</span><span class="info-value">${dateLabel}</span></div>
          ${heureLabel ? `<div class="info-row"><span class="info-label">Heure :</span><span class="info-value">${heureLabel}</span></div>` : ''}
          ${dureeLabel ? `<div class="info-row"><span class="info-label">Durée :</span><span class="info-value">${dureeLabel}</span></div>` : ''}
          ${responsableNom ? `<div class="info-row"><span class="info-label">Responsable :</span><span class="info-value">${escHtml(responsableNom)}</span></div>` : ''}
        </div>
        ${adminButtonHtml(adminBookingUrl(req, booking.id), 'Voir ce rendez-vous dans l’espace admin')}
      `);
      const adminText = `Nouveau rendez-vous accepté :\nClient: ${clientLabel}\nTel: ${booking.tel}\nEmail: ${booking.email}\nDate: ${dateLabel}${heureLabel ? `\nHeure: ${heureLabel}` : ''}${dureeLabel ? `\nDurée: ${dureeLabel}` : ''}${responsableNom ? `\nResponsable: ${responsableNom}` : ''}\n\nVoir dans l'espace admin : ${adminBookingUrl(req, booking.id)}`;
      queueMail(effJour.responsable_email, `Rendez-vous accepté - ${clientLabel}`, adminHtml, adminText);
    }
  } else {
    htmlContent = htmlTemplate('Rendez-vous refusé', `
      <h2>❌ Votre demande de rendez-vous n'a pas pu être acceptée</h2>
      <p>Bonjour <strong>${escHtml(bonjour)}</strong>,</p>
      <p>Nous sommes désolés de vous informer que votre demande de rendez-vous pour le <strong>${dateLabel}</strong> n'a pas pu être acceptée.</p>
      <div class="info-box">
        <div class="info-row"><span class="info-label">Date :</span><span class="info-value">${dateLabel}</span></div>
        <div class="info-row"><span class="info-label">Au nom de :</span><span class="info-value">${escHtml(clientLabel)}</span></div>
        <div class="info-row"><span class="info-label">Statut :</span><span class="info-value"><span style="color:#C8372B">Non acceptée</span></span></div>
      </div>
      <p>Cette décision peut être due à un agenda complet ou à une indisponibilité. N'hésitez pas à choisir une autre date disponible :</p>
      ${siteButtonHtml(req, 'Choisir une autre date')}
      <p style="margin-top:18px">Nous restons à votre disposition.</p>
    `);
    textContent = `Bonjour ${bonjour},\n\nNous sommes désolés, votre demande de rendez-vous du ${dateLabel} n'a pas pu être acceptée. N'hésitez pas à choisir une autre date.`;
  }
  
  queueMail(booking.email, subject, htmlContent, textContent);

  res.json({ ok: true });
}));

// Rétablir une demande refusée ou annulée par le client : elle redevient « En attente ».
// Toutes les règles d'une nouvelle demande sont revérifiées (date, jour ouvert, place, une demande par personne).
// Une annulation rétablie ne compte plus dans la limite des annulations du client (cancelled_at remis à NULL).
app.post('/api/admin/bookings/:id/restore', asyncHandler(async (req, res) => {
  const [[b0]] = await pool.query('SELECT date, email, tel FROM bookings WHERE id = ?', [req.params.id]);
  if (!b0) return res.status(404).json({ error: 'Introuvable' });
  const out = await withLocks(['date:' + b0.date, ...personKeys(b0.email, b0.tel)], async (conn) => {
      const [[b]] = await conn.query('SELECT * FROM bookings WHERE id = ?', [req.params.id]);
      if (!b) return [404, { error: 'Introuvable' }];
      if (!['rejected', 'cancelled'].includes(b.status)) return [400, { error: 'Seule une demande refusée ou annulée peut être rétablie.' }];
      if (b.date < todayIso()) return [409, { error: 'Impossible de rétablir : la date du rendez-vous est passée.' }];
      const settings = await getSettings();
      const fermes = (settings.jours_fermes || '').split(',').filter(Boolean).map(Number);
      if (fermes.includes(weekdayIndex(b.date)) || (await isDateBlocked(b.date, conn))) return [409, { error: 'Impossible de rétablir : ce jour est maintenant fermé ou bloqué.' }];
      const eff = effectiveForDate(settings, await getOverrideForDate(b.date, conn));
      if ((await countTaken(conn, b.date)) >= eff.max) return [409, { error: 'Impossible de rétablir : la journée est complète (la place a été reprise entre-temps).' }];
      const pw = personWhere(b.email, b.tel);
      const [[autre]] = await conn.query(`SELECT date FROM bookings WHERE ${pw.sql} AND status IN ('pending','accepted') AND date >= ? AND id <> ? LIMIT 1`, [...pw.args, todayIso(), b.id]);
      if (autre) return [409, { error: `Impossible de rétablir : cette personne a déjà une autre demande en cours (${formatDate(autre.date)}).` }];
      // Son ancien créneau a été repris entre-temps : on garde la demande, sans heure
      let note = null;
      if (b.heure_debut && b.responsable_id) {
        const sp = SL.slotParams(settings);
        const [autres] = await conn.query(
          "SELECT heure_debut, duree FROM bookings WHERE id <> ? AND date = ? AND responsable_id = ? AND status IN ('pending','accepted') AND heure_debut IS NOT NULL",
          [b.id, b.date, b.responsable_id]
        );
        const st = SL.toMin(b.heure_debut), d = Number(b.duree) || sp.duree;
        if (autres.some((x) => SL.clash(st, d, SL.toMin(x.heure_debut), Number(x.duree) || sp.duree, sp.active ? sp.ecart : 0))) {
          await conn.query('UPDATE bookings SET heure_debut = NULL, duree = NULL, responsable_id = NULL WHERE id = ?', [b.id]);
          note = `Son ancien créneau (${String(b.heure_debut).slice(0, 5)}) a été repris : choisissez une nouvelle heure en l'acceptant.`;
        }
      }
      await conn.query("UPDATE bookings SET status = 'pending', cancelled_at = NULL WHERE id = ?", [b.id]);
      return [200, { ok: true, id: b.id, status: 'pending', note }];
  });
  if (out[0] === 200) { publish('public', 'planning'); publish('admin', 'bookings'); }
  res.status(out[0]).json(out[1]);
}));

app.delete('/api/admin/bookings/:id', asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM bookings WHERE id = ?', [req.params.id]);
  publish('public', 'planning'); publish('admin', 'bookings');
  res.json({ ok: true });
}));

// Blocage de périodes / dates précises
app.get('/api/admin/blocked-dates', asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM blocked_dates ORDER BY date_debut ASC');
  res.json(rows);
}));

//_route publique pour les périodes bloquées (affichage client)
app.get('/api/public/blocked-dates', asyncHandler(async (req, res) => {
  // Dates + motif (affiché aux visiteurs dans le bandeau « Période bloquée » ; motif vide = rien d'affiché)
  const [rows] = await pool.query('SELECT id, date_debut, date_fin, motif FROM blocked_dates ORDER BY date_debut ASC');
  res.json(rows);
}));

// ---------- Responsables (liste, ajout, modification, activation) ----------
app.get('/api/admin/responsables', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  // Le responsable par défaut des Réglages a toujours sa fiche
  const def = (settings.responsable_id || settings.responsable_nom || settings.responsable_email) ? await defaultResponsable(pool, settings) : null;
  const [rows] = await pool.query('SELECT id, prenom, nom, email, civilite, actif, version FROM responsables ORDER BY actif DESC, nom ASC, prenom ASC');
  const today = todayIso();
  const [n] = await pool.query("SELECT responsable_id, COUNT(*) n FROM bookings WHERE date >= ? AND status IN ('pending','accepted') GROUP BY responsable_id", [today]);
  const m = Object.fromEntries(n.map((x) => [x.responsable_id, Number(x.n)]));
  // Responsable par défaut : suppression et désactivation bloquées tant qu'il n'est pas remplacé
  res.json(rows.map((r) => ({ ...r, actif: !!r.actif, a_venir: m[r.id] || 0, general: !!def && r.id === def.id, label: respLabelOf(r) })));
}));
// creation = true : la civilité est obligatoire (une fiche ancienne sans civilité reste modifiable)
function validResp(b, creation) {
  const nom = String(b.nom ?? '').trim(), email = String(b.email ?? '').trim().toLowerCase();
  const civilite = String(b.civilite ?? '').trim(), prenom = String(b.prenom ?? '').trim();
  if (!nom || nom.length > 120) return { error: 'Nom du responsable obligatoire (120 caractères max).' };
  if (prenom.length > 120) return { error: 'Prénom du responsable trop long (120 caractères max).' };
  if (email && (email.length > 190 || !V.EMAIL_RX.test(email))) return { error: 'Email du responsable invalide.' };
  if (civilite ? !CIVS.includes(civilite) : creation) return { error: 'Choisissez Monsieur ou Madame pour ce responsable.' };
  return { value: { prenom: prenom || null, nom, email, civilite: civilite || null } };
}
app.post('/api/admin/responsables', asyncHandler(async (req, res) => {
  const v = validResp(req.body || {}, true);
  if (v.error) return res.status(400).json({ error: v.error });
  if (v.value.email) {
    const [d] = await pool.query('SELECT id FROM responsables WHERE LOWER(email) = ?', [v.value.email]);
    if (d.length) return res.status(409).json({ error: 'Un responsable avec cet email existe déjà.' });
  }
  const [r] = await pool.query('INSERT INTO responsables (prenom, nom, email, civilite, actif) VALUES (?, ?, ?, ?, TRUE)', [v.value.prenom, v.value.nom, v.value.email, v.value.civilite]);
  publish('admin', 'responsables'); publish('public', 'planning');
  res.status(201).json({ id: r.insertId, ...v.value, actif: true, version: 1 });
}));
app.put('/api/admin/responsables/:id', asyncHandler(async (req, res) => {
  const id = V.validId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Introuvable' });
  const v = validResp(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  const actif = req.body.actif === true || req.body.actif === 1 || req.body.actif === 'true';
  const version = Number(req.body.version);
  if (!Number.isInteger(version)) return res.status(400).json({ error: 'Version manquante : rechargez la page.' });
  if (v.value.email) {
    const [d] = await pool.query('SELECT id FROM responsables WHERE LOWER(email) = ? AND id <> ?', [v.value.email, id]);
    if (d.length) return res.status(409).json({ error: 'Un autre responsable utilise déjà cet email.' });
  }
  const settings = await getSettings();
  const def = await defaultResponsable(pool, settings);
  const isDefault = !!def && def.id === id;
  if (isDefault && !actif) return res.status(409).json({ error: 'C’est le responsable par défaut : choisissez d’abord un autre responsable par défaut (étoile), puis désactivez-le.' });
  // Civilité / prénom absents de la requête (ex. bouton Activer/Désactiver d'une ancienne page) : on garde ceux en base
  const has = (k) => (k in (req.body || {}) ? 1 : 0);
  const [r] = await pool.query('UPDATE responsables SET nom = ?, email = ?, civilite = IF(? = 1, ?, civilite), prenom = IF(? = 1, ?, prenom), actif = ?, version = version + 1 WHERE id = ? AND version = ?',
    [v.value.nom, v.value.email, has('civilite'), v.value.civilite, has('prenom'), v.value.prenom, actif, id, version]);
  if (!r.affectedRows) return conflictOr404(res, 'responsables', id);
  // Responsable par défaut modifié ici => les Réglages suivent (nom affiché, email des notifications)
  if (isDefault) { await syncDefaultToSettings(pool, id); publish('admin', 'settings'); }
  const [[c]] = await pool.query("SELECT COUNT(*) n FROM bookings WHERE responsable_id = ? AND date >= ? AND status IN ('pending','accepted')", [id, todayIso()]);
  publish('admin', 'responsables'); publish('public', 'planning');
  res.json({ ok: true, warning: !actif && c.n ? `Ce responsable a encore ${c.n} rendez-vous à venir : ils sont conservés, pensez à les réattribuer si besoin.` : null });
}));
// ---------- Jours fériés ajoutés par l'admin ----------
// (les fêtes connues — Noël, 1er janvier, Pâques… — sont calculées par la page chaque année)
app.get('/api/admin/jours-feries', asyncHandler(async (req, res) => {
  const [rows] = await pool.query("SELECT id, nom, DATE_FORMAT(date, '%Y-%m-%d') date, annuel FROM jours_feries ORDER BY MONTH(date), DAY(date), id");
  res.json(rows.map((r) => ({ ...r, annuel: !!r.annuel })));
}));
app.post('/api/admin/jours-feries', asyncHandler(async (req, res) => {
  const nom = String((req.body || {}).nom ?? '').trim(), date = String((req.body || {}).date ?? '').trim();
  const annuel = req.body.annuel === true || req.body.annuel === 1 || req.body.annuel === 'true';
  if (!nom || nom.length > 120) return res.status(400).json({ error: 'Nom du jour férié obligatoire (120 caractères max).' });
  if (!V.isIsoDate(date)) return res.status(400).json({ error: 'Date invalide.' });
  const [[dup]] = annuel
    ? await pool.query('SELECT id FROM jours_feries WHERE annuel = 1 AND MONTH(date) = MONTH(?) AND DAY(date) = DAY(?)', [date, date])
    : await pool.query('SELECT id FROM jours_feries WHERE annuel = 0 AND date = ?', [date]);
  if (dup) return res.status(409).json({ error: 'Un jour férié existe déjà à cette date.' });
  const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM jours_feries');
  if (n >= 200) return res.status(409).json({ error: 'Trop de jours fériés enregistrés (200 au maximum).' });
  const [r] = await pool.query('INSERT INTO jours_feries (nom, date, annuel) VALUES (?, ?, ?)', [nom, date, annuel]);
  publish('admin', 'jours-feries');
  res.status(201).json({ id: r.insertId, nom, date, annuel });
}));
app.delete('/api/admin/jours-feries/:id', asyncHandler(async (req, res) => {
  const id = V.validId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Introuvable' });
  const [r] = await pool.query('DELETE FROM jours_feries WHERE id = ?', [id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Ce jour férié a déjà été supprimé.' });
  publish('admin', 'jours-feries');
  res.json({ ok: true });
}));
// Choisir le responsable par défaut directement depuis la liste (étoile) : les Réglages suivent
app.post('/api/admin/responsables/:id/default', asyncHandler(async (req, res) => {
  const id = V.validId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Introuvable' });
  const [[r]] = await pool.query('SELECT id, actif, email FROM responsables WHERE id = ?', [id]);
  if (!r) return res.status(404).json({ error: 'Ce responsable n’existe plus.' });
  if (!r.actif) return res.status(409).json({ error: 'Activez d’abord ce responsable pour en faire le responsable par défaut.' });
  await syncDefaultToSettings(pool, id);
  publish('admin', 'settings'); publish('admin', 'responsables'); publish('public', 'planning');
  res.json({ ok: true, warning: r.email ? null : 'Ce responsable n’a pas d’email : personne ne sera prévenu des nouvelles demandes. Ajoutez-lui un email.' });
}));
// Suppression définitive d'un responsable.
// Refusée s'il a encore des rendez-vous à venir, s'il est le responsable général des Réglages
// ou celui d'une règle spéciale encore en cours (il serait aussitôt recréé).
// Son historique (rendez-vous passés, refusés, annulés) est conservé, sans responsable attribué.
app.delete('/api/admin/responsables/:id', asyncHandler(async (req, res) => {
  const id = V.validId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Introuvable' });
  const [[r]] = await pool.query('SELECT id, nom, email FROM responsables WHERE id = ?', [id]);
  if (!r) return res.status(404).json({ error: 'Ce responsable a déjà été supprimé.' });
  const email = (r.email || '').toLowerCase();
  const matches = (nom, mail) => (email && (mail || '').toLowerCase() === email) || (!mail && nom && nom === r.nom);
  const s = await getSettings();
  const def = await defaultResponsable(pool, s);
  if (def ? def.id === id : matches(s.responsable_nom, s.responsable_email)) {
    return res.status(409).json({ error: 'C’est le responsable par défaut (Réglages) : choisissez d’abord un autre responsable par défaut, puis supprimez-le.' });
  }
  const [ovs] = await pool.query('SELECT responsable_nom, responsable_email FROM date_overrides WHERE date_fin >= ?', [todayIso()]);
  if (ovs.some((o) => matches(o.responsable_nom, o.responsable_email))) {
    return res.status(409).json({ error: 'Ce responsable est utilisé par une règle spéciale en cours ou à venir : modifiez ou supprimez d’abord cette règle.' });
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[c]] = await conn.query("SELECT COUNT(*) n FROM bookings WHERE responsable_id = ? AND date >= ? AND status IN ('pending','accepted') FOR UPDATE", [id, todayIso()]);
    if (c.n) {
      await conn.rollback();
      return res.status(409).json({ error: `Impossible : ce responsable a encore ${c.n} rendez-vous à venir. Réattribuez-les ou désactivez-le plutôt.` });
    }
    await conn.query('UPDATE bookings SET responsable_id = NULL WHERE responsable_id = ?', [id]);
    await conn.query('DELETE FROM responsables WHERE id = ?', [id]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    // Un rendez-vous vient de lui être attribué en même temps (clé étrangère RESTRICT)
    if (e && e.code === 'ER_ROW_IS_REFERENCED_2') return res.status(409).json({ error: 'Un rendez-vous vient de lui être attribué : réessayez après vérification.' });
    throw e;
  } finally { conn.release(); }
  publish('admin', 'responsables'); publish('admin', 'bookings'); publish('public', 'planning');
  res.json({ ok: true });
}));
// Verrouillage optimiste : la ligne existe mais sa version a changé => un autre admin l'a modifiée
async function conflictOr404(res, table, id) {
  const [[row]] = await pool.query(`SELECT id FROM ${table} WHERE id = ?`, [id]);
  if (!row) return res.status(404).json({ error: 'Introuvable' });
  return res.status(409).json({ code: 'VERSION', error: 'Cette donnée vient d’être modifiée par un autre administrateur. La page a été mise à jour : vérifiez puis recommencez.' });
}

// ---------- Paramètres des créneaux ----------
app.get('/api/admin/slot-settings', asyncHandler(async (req, res) => {
  const s0 = await getSettings();
  const t = (x) => (x == null ? '' : String(x).slice(0, 5));
  res.json({
    sep_active: !!s0.sep_active, client_choisit_heure: !!s0.client_choisit_heure, client_choisit_responsable: !!s0.client_choisit_responsable,
    duree_rdv: s0.duree_rdv, ecart_min: s0.ecart_min, heure_ouverture: t(s0.heure_ouverture), heure_fermeture: t(s0.heure_fermeture),
    pause_debut: t(s0.pause_debut), pause_fin: t(s0.pause_fin), version: s0.slots_version,
  });
}));
app.put('/api/admin/slot-settings', asyncHandler(async (req, res) => {
  const v = SL.validateSlotSettings(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  const version = Number((req.body || {}).version);
  if (!Number.isInteger(version)) return res.status(400).json({ error: 'Version manquante : rechargez la page.' });
  const x = v.value;
  const [r] = await pool.query(
    `UPDATE settings SET sep_active=?, client_choisit_heure=?, client_choisit_responsable=?, duree_rdv=?, ecart_min=?,
       heure_ouverture=?, heure_fermeture=?, pause_debut=?, pause_fin=?, slots_version = slots_version + 1
     WHERE id = 1 AND slots_version = ?`,
    [x.sep_active, x.client_choisit_heure, x.client_choisit_responsable, x.duree_rdv, x.ecart_min, x.heure_ouverture, x.heure_fermeture, x.pause_debut, x.pause_fin, version]
  );
  if (!r.affectedRows) return res.status(409).json({ code: 'VERSION', error: 'Les paramètres des créneaux viennent d’être modifiés par un autre administrateur. La page a été mise à jour : vérifiez puis recommencez.' });
  // Les rendez-vous existants ne sont JAMAIS modifiés : on signale seulement ceux qui ne respectent plus les nouveaux réglages
  const p = SL.slotParams({ ...x, sep_active: 1 });
  const [futurs] = await pool.query(
    "SELECT id, date, heure_debut, duree, responsable_id, prenom, nom FROM bookings WHERE date >= ? AND status IN ('pending','accepted') AND heure_debut IS NOT NULL ORDER BY date, heure_debut",
    [todayIso()]
  );
  const warnings = [];
  if (x.sep_active) {
    for (const b of futurs) {
      const st = SL.toMin(b.heure_debut), d = Number(b.duree) || p.duree;
      const hors = SL.withinHours(p, st, d);
      const proche = futurs.find((o) => o.id !== b.id && o.date === b.date && o.responsable_id === b.responsable_id && SL.clash(st, d, SL.toMin(o.heure_debut), Number(o.duree) || p.duree, p.ecart) && o.id < b.id);
      if (hors || proche) warnings.push(`${b.date.split('-').reverse().join('/')} ${String(b.heure_debut).slice(0, 5)} — ${b.prenom} ${b.nom} : ${hors || 'trop proche d’un autre rendez-vous avec le nouvel écart'}`);
    }
  }
  publish('public', 'planning'); publish('admin', 'slot-settings');
  res.json({ ok: true, warnings });
}));
// Créneaux libres d'un jour pour le formulaire « Accepter » (toutes les heures possibles, par responsable)
app.get('/api/admin/slots', asyncHandler(async (req, res) => {
  const date = String(req.query.date || '');
  if (!V.isIsoDate(date)) return res.status(400).json({ error: 'Date invalide' });
  const settings = await getSettings();
  const { p, slots } = await computeFreeSlots(pool, date, settings, { excludeId: Number(req.query.exclude) || 0, ignoreMax: true });
  res.json({ active: p.active, duree: p.duree, slots });
}));

app.post('/api/admin/blocked-dates', asyncHandler(async (req, res) => {
  const v = V.validateBlocked(req.body);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const { date_debut, date_fin, motif } = v.value;
  const [result] = await pool.query('INSERT INTO blocked_dates (date_debut, date_fin, motif) VALUES (?, ?, ?)', [date_debut, date_fin, motif]);
  publish('public', 'planning'); publish('admin', 'blocked');
  res.status(201).json({ id: result.insertId, date_debut, date_fin, motif });
}));

// Modifier une période bloquée existante (édition depuis la liste)
app.put('/api/admin/blocked-dates/:id', asyncHandler(async (req, res) => {
  const id = V.validId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Introuvable' });
  const v = V.validateBlocked(req.body);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const { date_debut, date_fin, motif } = v.value;
  const version = Number(req.body.version);
  if (!Number.isInteger(version)) return res.status(400).json({ error: 'Version manquante : rechargez la page.' });
  const [result] = await pool.query('UPDATE blocked_dates SET date_debut=?, date_fin=?, motif=?, version = version + 1 WHERE id=? AND version=?', [date_debut, date_fin, motif, id, version]);
  if (result.affectedRows === 0) return conflictOr404(res, 'blocked_dates', id);
  publish('public', 'planning'); publish('admin', 'blocked');
  res.json({ id, date_debut, date_fin, motif });
}));

app.delete('/api/admin/blocked-dates/:id', asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM blocked_dates WHERE id = ?', [req.params.id]);
  publish('public', 'planning'); publish('admin', 'blocked');
  res.json({ ok: true });
}));

// ---------- Surcharges par date / période (max par jour + responsable dédié) ----------
app.get('/api/admin/date-overrides', asyncHandler(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM date_overrides ORDER BY date_debut ASC');
  res.json(rows);
}));

app.post('/api/admin/date-overrides', asyncHandler(async (req, res) => {
  const v = V.validateOverride(req.body);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const o = v.value;
  const [result] = await pool.query(
    'INSERT INTO date_overrides (date_debut, date_fin, max_par_jour, responsable_nom, responsable_email, motif) VALUES (?, ?, ?, ?, ?, ?)',
    [o.date_debut, o.date_fin, o.max_par_jour, o.responsable_nom, o.responsable_email, o.motif]
  );
  publish('public', 'planning'); publish('admin', 'overrides');
  res.status(201).json({ id: result.insertId, ...o });
}));

app.put('/api/admin/date-overrides/:id', asyncHandler(async (req, res) => {
  const id = V.validId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Introuvable' });
  const v = V.validateOverride(req.body);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const o = v.value;
  const [result] = await pool.query(
    'UPDATE date_overrides SET date_debut=?, date_fin=?, max_par_jour=?, responsable_nom=?, responsable_email=?, motif=?, version = version + 1 WHERE id=? AND version=?',
    [o.date_debut, o.date_fin, o.max_par_jour, o.responsable_nom, o.responsable_email, o.motif, id, Number(req.body.version)]
  );
  if (result.affectedRows === 0) return conflictOr404(res, 'date_overrides', id);
  publish('public', 'planning'); publish('admin', 'overrides');
  res.json({ id, ...o });
}));

app.delete('/api/admin/date-overrides/:id', asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM date_overrides WHERE id = ?', [req.params.id]);
  publish('public', 'planning'); publish('admin', 'overrides');
  res.json({ ok: true });
}));

// ---------- Statistiques de l'admin (bloc « Activité » + pastille des demandes en attente) ----------
app.get('/api/admin/stats', asyncHandler(async (req, res) => {
  const today = todayIso();
  const [[c]] = await pool.query(
    `SELECT
       SUM(status = 'pending'   AND date >= ?) AS en_attente,
       SUM(status = 'accepted'  AND date >= ?) AS a_venir,
       SUM(status = 'cancelled' AND cancelled_at >= NOW() - INTERVAL 30 DAY) AS annulations_30j
     FROM bookings`,
    [today, today]
  );
  // Remplissage des 7 prochains jours : places prises / places ouvertes (jours fermés et bloqués exclus)
  const settings = await getSettings();
  const fermes = (settings.jours_fermes || '').split(',').filter(Boolean).map(Number);
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
    days.push(d.toISOString().slice(0, 10));
  }
  const fin = days[6];
  const overrides = await getOverridesInRange(today, fin);
  const [blocked] = await pool.query('SELECT date_debut, date_fin FROM blocked_dates WHERE date_debut <= ? AND date_fin >= ?', [fin, today]);
  const [taken] = await pool.query("SELECT date, COUNT(*) AS n FROM bookings WHERE date BETWEEN ? AND ? AND status IN ('pending','accepted') GROUP BY date", [today, fin]);
  const takenMap = Object.fromEntries(taken.map((t) => [t.date, Number(t.n)]));
  let capacite = 0, pris = 0;
  const jours = []; // détail jour par jour (affiché dans Réglages)
  for (const iso of days) {
    const ferme = fermes.includes(weekdayIndex(iso)), bloque = blocked.some((b) => iso >= b.date_debut && iso <= b.date_fin);
    const ov = pickOverrideForDate(overrides, iso);
    const max = Number(effectiveForDate(settings, ov).max) || 0, n = takenMap[iso] || 0;
    jours.push({ date: iso, statut: ferme ? 'ferme' : bloque ? 'bloque' : n >= max ? 'complet' : 'ouvert', pris: n, max, special: !!ov });
    if (ferme || bloque) continue;
    capacite += max;
    pris += n;
  }
  res.json({
    en_attente: Number(c.en_attente) || 0,
    a_venir: Number(c.a_venir) || 0,
    annulations_30j: Number(c.annulations_30j) || 0,
    semaine: { pris, capacite },
    jours,
  });
}));

// ---------- Annulation par le client (lien personnel reçu par email) ----------
// GET : affiche le rendez-vous et dit si l'annulation est encore possible (n'annule rien :
// les messageries « visitent » parfois les liens des emails). POST : annule vraiment.
const cancelLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: { error: 'Trop de tentatives, réessayez plus tard' } });
const CANCEL_MSG = {
  deja_annule: 'Ce rendez-vous a déjà été annulé.',
  refuse: 'Cette demande a été refusée : il n’y a rien à annuler.',
  passe: 'Ce rendez-vous est déjà passé.',
};
// Messages construits à la demande : ils reprennent les valeurs réglées par l'admin
Object.defineProperty(CANCEL_MSG, 'trop_tard', { enumerable: true, get: () => `Il est trop tard pour annuler en ligne (moins de ${CANCEL.delai} h avant le rendez-vous). Contactez-nous directement.` });
Object.defineProperty(CANCEL_MSG, 'limite', { enumerable: true, get: () => `Vous avez déjà annulé ${CANCEL.max} rendez-vous ces ${CANCEL.jours} derniers jours : l’annulation en ligne n’est plus possible. Contactez-nous directement.` });
// Annulations récentes de la personne (même email OU même téléphone)
async function recentCancels(b) {
  if (!(CANCEL.max > 0)) return 0;
  const pw = personWhere(b.email, b.tel);
  const [[{ n }]] = await pool.query(`SELECT COUNT(*) n FROM bookings WHERE ${pw.sql} AND status = 'cancelled' AND cancelled_at >= NOW() - INTERVAL ? DAY`, [...pw.args, CANCEL.jours]);
  return Number(n);
}
async function findByToken(token) {
  if (!/^[0-9a-f]{64}$/.test(String(token))) return null; // évite toute requête avec un code mal formé
  const [[b]] = await pool.query('SELECT * FROM bookings WHERE cancel_token = ?', [token]);
  return b || null;
}
function publicBooking(b, nAnnul = 0) {
  const chk = cancelCheck(b, nAnnul);
  return {
    date: b.date, civilite: b.civilite || null, prenom: b.prenom, nom: b.nom, status: b.status,
    heure: b.status === 'accepted' && b.heure_debut ? String(b.heure_debut).slice(0, 5) : null,
    peutAnnuler: chk.ok,
    raison: chk.ok ? null : CANCEL_MSG[chk.raison],
    limite: chk.ok ? fmtDateTimeBenin(chk.limite) : null,
  };
}

app.get('/api/public/cancel/:token', cancelLimiter, asyncHandler(async (req, res) => {
  const b = await findByToken(req.params.token);
  if (!b) return res.status(404).json({ error: 'Lien d’annulation invalide ou expiré.' });
  await getSettings(); // règles d'annulation à jour
  res.json(publicBooking(b, await recentCancels(b)));
}));

app.post('/api/public/cancel/:token', cancelLimiter, asyncHandler(async (req, res) => {
  const b = await findByToken(req.params.token);
  if (!b) return res.status(404).json({ error: 'Lien d’annulation invalide ou expiré.' });
  await getSettings(); // règles d'annulation à jour
  const nAnnul = await recentCancels(b);
  const chk = cancelCheck(b, nAnnul);
  if (!chk.ok) return res.status(409).json({ error: CANCEL_MSG[chk.raison], ...publicBooking(b, nAnnul) });

  // La condition sur le statut évite une double annulation (deux clics simultanés)
  const [upd] = await pool.query(
    "UPDATE bookings SET status = 'cancelled', cancelled_at = NOW() WHERE id = ? AND status IN ('pending','accepted')",
    [b.id]
  );
  if (upd.affectedRows === 0) return res.status(409).json({ error: CANCEL_MSG.deja_annule });
  publish('public', 'planning'); publish('admin', 'bookings');

  const dateLabel = formatDate(b.date);
  const heure = b.status === 'accepted' && b.heure_debut ? String(b.heure_debut).slice(0, 5) : '';
  const hb = { nom: escHtml(b.nom), prenom: escHtml(b.prenom), tel: escHtml(b.tel), email: escHtml(b.email) };
  const clientLabel = withCiv(b.civilite, `${b.prenom} ${b.nom}`), bonjour = salutation(b.civilite, b.prenom, b.nom);

  // Prévenir le responsable du jour : rien à faire de son côté, la place est déjà libérée
  const eff = effectiveForDate(await getSettings(), await getOverrideForDate(b.date));
  if (eff.responsable_email) {
    queueMail(
      eff.responsable_email,
      `Rendez-vous annulé par le client - ${dateLabel}`,
      htmlTemplate('Rendez-vous annulé', `
        <h2>🚫 Rendez-vous annulé par le client</h2>
        <p>Le client a annulé lui-même son rendez-vous.</p>
        <p><strong>Aucune action n'est nécessaire</strong> : la place a été libérée automatiquement dans le calendrier.</p>
        <div class="info-box">
          <div class="info-row"><span class="info-label">Client :</span><span class="info-value">${escHtml(clientLabel)}</span></div>
          <div class="info-row"><span class="info-label">Téléphone :</span><span class="info-value">${hb.tel}</span></div>
          <div class="info-row"><span class="info-label">Email :</span><span class="info-value">${hb.email}</span></div>
          <div class="info-row"><span class="info-label">Date :</span><span class="info-value">${dateLabel}${heure ? ' à ' + heure : ''}</span></div>
        </div>
        ${adminButtonHtml(adminBookingUrl(req, b.id), 'Voir dans l’espace admin')}`),
      `Rendez-vous annulé par le client (aucune action nécessaire, la place est libérée).\nClient : ${clientLabel}\nTél : ${b.tel}\nEmail : ${b.email}\nDate : ${dateLabel}${heure ? ' à ' + heure : ''}\n\nVoir dans l'espace admin : ${adminBookingUrl(req, b.id)}`
    );
  }
  // Confirmation au client
  queueMail(
    b.email,
    `Rendez-vous annulé - ${dateLabel}`,
    htmlTemplate('Rendez-vous annulé', `
      <h2>🗓️ Votre rendez-vous est annulé</h2>
      <p>Bonjour <strong>${escHtml(bonjour)}</strong>,</p>
      <p>Votre annulation a bien été prise en compte. Merci d'avoir libéré votre place : quelqu'un d'autre pourra en profiter.</p>
      <div class="info-box">
        <div class="info-row"><span class="info-label">Date :</span><span class="info-value">${dateLabel}</span></div>
        ${heure ? `<div class="info-row"><span class="info-label">Heure :</span><span class="info-value">${heure}</span></div>` : ''}
        <div class="info-row"><span class="info-label">Au nom de :</span><span class="info-value">${escHtml(clientLabel)}</span></div>
        <div class="info-row"><span class="info-label">Statut :</span><span class="info-value"><span style="color:#C8372B">Annulé</span></span></div>
      </div>
      <p>Vous pouvez faire une nouvelle demande à tout moment :</p>
      ${siteButtonHtml(req)}
      <p style="margin-top:18px">À bientôt.</p>`),
    `Bonjour ${bonjour},\n\nVotre rendez-vous du ${dateLabel}${heure ? ' à ' + heure : ''} a bien été annulé. Merci d'avoir libéré votre place.`
  );

  res.json({ ok: true, ...publicBooking({ ...b, status: 'cancelled' }) });
}));

// Sert le frontend (frontend/index.html) à la racine, pour pouvoir ouvrir
// directement http://localhost:4000 sans Apache en local.
const FRONTEND_DIR = require('path').join(__dirname, '..', 'frontend');
// Pages HTML jamais gardées en cache par le navigateur : chacun reçoit toujours la dernière version
// (Edge ressortait une ancienne copie de /admin, alors que /admin/ — jamais visitée — fonctionnait).
const NO_CACHE = 'no-store, no-cache, must-revalidate, max-age=0';
app.use(express.static(FRONTEND_DIR, {
  setHeaders: (res, file) => { if (file.endsWith('.html')) { res.setHeader('Cache-Control', NO_CACHE); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); } },
}));
const sendIndex = (req, res) => res.sendFile(require('path').join(FRONTEND_DIR, 'index.html'), {
  cacheControl: false, lastModified: false, etag: false, headers: { 'Cache-Control': NO_CACHE, Pragma: 'no-cache', Expires: '0' },
});
// Espace administrateur sur son propre lien : /admin (avec ou sans « / » final, quelle que soit la casse)
app.get(/^\/admin\/?$/i, sendIndex);
// Page « Annuler mon rendez-vous » (lien envoyé par email)
app.get('/annuler/:token', sendIndex);

// Middleware d'erreur global : capte tout ce qui n'a pas été géré plus haut
// et répond proprement au lieu de laisser la requête planter le serveur.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // Erreurs « normales » : réponse claire, sans détail technique
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Requête invalide.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Requête trop volumineuse.' });
  if (err.status === 503) return res.status(503).json({ error: err.message });
  console.error('Erreur non gérée sur', req.method, req.path, ':', err.message);
  res.status(500).json({ error: 'Erreur serveur' });
});

// ---------- Temps réel (Socket.IO) ----------
// Les visiteurs reçoivent seulement « le planning a changé » (aucune donnée personnelle) ;
// les admins (session valide vérifiée à la connexion) reçoivent en plus les changements de l'admin.
const http = require('http');
const server = http.createServer(app);
const { Server } = require('socket.io');
const io = new Server(server, {
  path: '/socket.io',
  serveClient: true,
  cors: { origin: (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin)), credentials: true },
  maxHttpBufferSize: 1e4, // les clients n'envoient rien d'utile : messages limités à 10 Ko
});
io.use(async (socket, next) => {
  try {
    const cookies = Object.fromEntries(String(socket.handshake.headers.cookie || '').split(';').map((c) => c.trim().split('=').map(decodeURIComponent)).filter((x) => x[0]));
    const p = await readAdminSession({ cookies });
    socket.data.adminJti = p && !p.idle ? p.jti : null;
    next();
  } catch (e) { next(); }
});
io.on('connection', (socket) => {
  socket.join('public');
  if (socket.data.adminJti) socket.join('admin');
});
// Regroupe les notifications (≤ 4 par seconde et par canal) : pas de tempête de messages sous forte charge
const pendingPub = { public: new Set(), admin: new Set() };
let pubTimer = null;
publish = (room, what) => {
  if (room === 'public') publicCache.clear(); // les visiteurs verront tout de suite la nouvelle situation
  pendingPub[room].add(what);
  if (pubTimer) return;
  pubTimer = setTimeout(() => {
    pubTimer = null;
    for (const r of ['public', 'admin']) {
      if (pendingPub[r].size) { io.to(r).emit('changed', { what: [...pendingPub[r]] }); pendingPub[r].clear(); }
    }
  }, 250);
};
// Changement du code admin : les AUTRES sessions admin connectées sont déconnectées immédiatement
onAdminCodeChanged = (keepJti) => {
  for (const sock of io.sockets.sockets.values()) {
    if (sock.data.adminJti && sock.data.adminJti !== keepJti) { sock.emit('session:revoked'); sock.leave('admin'); sock.data.adminJti = null; }
  }
};
// Déconnexion : la session concernée quitte le canal admin
onAdminLogout = (jti) => {
  for (const sock of io.sockets.sockets.values()) if (sock.data.adminJti === jti) { sock.leave('admin'); sock.data.adminJti = null; }
};

// ---------- Arrêt propre (redéploiement Coolify = SIGTERM) ----------
// On n'accepte plus de connexions, on termine les requêtes en cours et on laisse partir les emails en file
// (10 s maximum), puis on ferme MySQL.
let stopping = false;
async function shutdown(sig) {
  if (stopping) return; stopping = true;
  console.log(`Arrêt demandé (${sig}) : fin des requêtes en cours et des emails en attente…`);
  const t0 = Date.now();
  io.close();
  server.close();
  while ((mailQueue.length || mailActive) && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 200));
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ---------- Démarrage ----------
const PORT = process.env.PORT || 4000;
require('./db-migrate').migrate(pool) // ajoute les colonnes manquantes (base locale existante)
  .then(() => ensureAdminCode())
  .then(() => verifySmtp())
  .then(() => {
    server.listen(PORT, () => {
      console.log(`API démarrée sur le port ${PORT}`);
      console.log(`Site disponible sur : http://localhost:${PORT}`);
      console.log(`Espace admin      : http://localhost:${PORT}/admin`);
    });
  })
  .catch((err) => {
    console.error('Impossible de se connecter à MySQL au démarrage:', err.message);
    process.exit(1);
  });