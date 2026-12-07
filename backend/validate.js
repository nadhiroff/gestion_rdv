// Validation côté serveur des formulaires de l'admin.
// Chaque fonction renvoie { ok: true, value } (valeurs nettoyées) ou { ok: false, error } (message en français).
// Le contrôle dans la page ne suffit pas : toute requête envoyée directement à l'API passe aussi par ici.

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function str(v) {
  return v === undefined || v === null ? '' : String(v).trim();
}
// 'AAAA-MM-JJ' et date réelle (refuse 2027-02-30)
function isIsoDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
function fail(error) {
  return { ok: false, error };
}

function validateSettings(body) {
  if (!body || typeof body !== 'object') return fail('Requête vide.');
  for (const k of ['responsable_nom', 'responsable_email', 'max_par_jour', 'jours_fermes']) {
    if (!(k in body)) return fail(`Champ manquant : ${k}.`);
  }
  const nom = str(body.responsable_nom);
  const email = str(body.responsable_email).toLowerCase();
  if (nom.length > 120) return fail('Nom du responsable trop long (120 caractères max).');
  if (email && (email.length > 190 || !EMAIL_RX.test(email))) return fail('Email du responsable invalide.');
  const max = Number(body.max_par_jour);
  if (!Number.isInteger(max) || max < 1 || max > 1000) return fail('Le maximum par jour doit être un nombre entier entre 1 et 1000.');
  const raw = Array.isArray(body.jours_fermes) ? body.jours_fermes.join(',') : str(body.jours_fermes);
  const jours = raw === '' ? [] : raw.split(',').map((x) => x.trim());
  if (!jours.every((j) => /^[0-6]$/.test(j))) return fail('Jours fermés invalides.');
  const uniques = [...new Set(jours.map(Number))].sort((a, b) => a - b);
  if (uniques.length === 7) return fail('Impossible de fermer les 7 jours de la semaine.');
  // Règles d'annulation (facultatives : absentes = inchangées)
  const annul = {};
  for (const [k, lo, hi, lab] of [['annul_max', 0, 50, 'Le nombre d’annulations autorisées doit être entre 0 et 50.'],
    ['annul_jours', 1, 365, 'La période des annulations doit être entre 1 et 365 jours.'],
    ['annul_delai_h', 0, 168, 'Le délai d’annulation doit être entre 0 et 168 heures (7 jours).']]) {
    if (body[k] === undefined || body[k] === null || body[k] === '') continue;
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) return fail(lab);
    annul[k] = n;
  }
  return { ok: true, value: { responsable_nom: nom, responsable_email: email, max_par_jour: max, jours_fermes: uniques.join(','), ...annul } };
}

function validatePeriod(body) {
  const debut = str(body && body.date_debut);
  const fin = str(body && body.date_fin) || debut;
  if (!debut) return fail('La date de début est obligatoire.');
  if (!isIsoDate(debut) || !isIsoDate(fin)) return fail('Date invalide (format attendu : AAAA-MM-JJ).');
  if (fin < debut) return fail('La date de fin doit être le même jour ou après la date de début.');
  return { ok: true, value: { date_debut: debut, date_fin: fin } };
}

function validateBlocked(body) {
  const p = validatePeriod(body);
  if (!p.ok) return p;
  const motif = str(body.motif);
  if (motif.length > 200) return fail('Motif trop long (200 caractères max).');
  return { ok: true, value: { ...p.value, motif } };
}

function validateOverride(body) {
  const p = validatePeriod(body);
  if (!p.ok) return p;
  const rawMax = body.max_par_jour;
  let max = null;
  if (!(rawMax === '' || rawMax === undefined || rawMax === null)) {
    max = Number(rawMax);
    if (!Number.isInteger(max) || max < 0 || max > 1000) return fail('Le maximum doit être un nombre entier entre 0 et 1000.');
  }
  const nom = str(body.responsable_nom);
  const email = str(body.responsable_email).toLowerCase();
  if (nom.length > 120) return fail('Nom du responsable trop long (120 caractères max).');
  if (email && (email.length > 190 || !EMAIL_RX.test(email))) return fail('Email du responsable invalide.');
  if (max === null && !nom && !email) return fail('Indiquez au moins un maximum, un responsable ou un email.');
  const motif = str(body.motif);
  if (motif.length > 200) return fail('Motif trop long (200 caractères max).');
  return { ok: true, value: { ...p.value, max_par_jour: max, responsable_nom: nom || null, responsable_email: email || null, motif } };
}

// Identifiant numérique d'URL (/:id)
function validId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 2 ** 31 ? n : null;
}

module.exports = { validateSettings, validateBlocked, validateOverride, validId, isIsoDate, EMAIL_RX };
