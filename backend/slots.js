// Moteur des créneaux (phase 2) — fonctions pures, testables sans base de données.
//
// Principe :
//  - grille de la journée : de l'ouverture à la fermeture, un créneau toutes les (durée + écart) minutes,
//    sans chevaucher la pause ; un créneau doit finir au plus tard à la fermeture ;
//  - chaque responsable a son propre planning : un créneau est libre pour un responsable s'il ne touche
//    aucun de ses rendez-vous actifs, écart compris (ex. écart 30 min : 10h00–10h30 réservé bloque
//    jusqu'à 11h00 ; 10h45 est refusé) ;
//  - plusieurs responsables libres = plusieurs clients possibles à la même heure.

const toMin = (t) => {
  if (t == null || t === '') return null;
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + (m || 0);
};
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// Paramètres lisibles depuis la ligne settings
function slotParams(s) {
  return {
    active: !!Number(s.sep_active),
    // Trois réglages indépendants :
    //  - active      : l'admin doit respecter durée / écart / horaires en acceptant
    //  - clientHeure : le visiteur choisit un créneau (calculé avec durée / écart / horaires)
    //  - clientResp  : le visiteur choisit son responsable (avec ou sans heure)
    clientHeure: !!Number(s.client_choisit_heure),
    clientResp: !!Number(s.client_choisit_responsable),
    duree: Number(s.duree_rdv) || 30,
    ecart: Number(s.ecart_min) || 0,
    ouverture: toMin(s.heure_ouverture) ?? 480,
    fermeture: toMin(s.heure_fermeture) ?? 1020,
    pauseDebut: toMin(s.pause_debut),
    pauseFin: toMin(s.pause_fin),
    get grille() { return this.active || this.clientHeure; }, // les horaires comptent-ils ?
  };
}

// Heures de début possibles (minutes) pour une journée
function grid(p) {
  const out = [];
  const step = p.duree + p.ecart;
  if (step <= 0) return out;
  for (let t = p.ouverture; t + p.duree <= p.fermeture; t += step) {
    if (p.pauseDebut != null && p.pauseFin != null && t < p.pauseFin && t + p.duree > p.pauseDebut) continue;
    out.push(t);
  }
  return out;
}

// Deux rendez-vous [s, s+d) et [es, es+ed) sont-ils trop proches compte tenu de l'écart ?
function clash(s, d, es, ed, ecart) {
  return s < es + ed + ecart && es < s + d + ecart;
}

// Un horaire posé par l'admin respecte-t-il les heures d'ouverture et la pause ?
function withinHours(p, start, duree) {
  if (start < p.ouverture || start + duree > p.fermeture) return 'en dehors des heures d’ouverture (' + toHHMM(p.ouverture) + '–' + toHHMM(p.fermeture) + ')';
  if (p.pauseDebut != null && p.pauseFin != null && start < p.pauseFin && start + duree > p.pauseDebut) return 'pendant la pause (' + toHHMM(p.pauseDebut) + '–' + toHHMM(p.pauseFin) + ')';
  return null;
}

// Créneaux libres d'une journée.
//  bookings : rendez-vous actifs du jour avec heure [{ responsable_id, heure_debut, duree }]
//  responsables : [{ id, nom }] disponibles ce jour-là
//  minStart : minutes à partir desquelles un créneau est encore réservable (aujourd'hui : maintenant)
//  restantJour : places restantes selon le maximum par jour
function freeSlots(p, bookings, responsables, { minStart = 0, restantJour = Infinity } = {}) {
  if (!p.grille || restantJour <= 0 || !responsables.length) return [];
  const byResp = new Map(responsables.map((r) => [r.id, []]));
  for (const b of bookings) {
    if (b.heure_debut == null || !byResp.has(b.responsable_id)) continue;
    byResp.get(b.responsable_id).push([toMin(b.heure_debut), Number(b.duree) || p.duree]);
  }
  const out = [];
  for (const t of grid(p)) {
    if (t < minStart) continue;
    const libres = responsables.filter((r) => !byResp.get(r.id).some(([es, ed]) => clash(t, p.duree, es, ed, p.ecart)));
    if (libres.length) out.push({ heure: toHHMM(t), libres: libres.length, responsables: libres.map((r) => ({ id: r.id, nom: r.label || r.nom })) });
  }
  return out;
}

// Validation des paramètres envoyés par l'admin
function validateSlotSettings(b) {
  const bool = (v) => v === true || v === 1 || v === '1' || v === 'true';
  const t = (v) => (v == null || v === '' ? null : String(v).slice(0, 5));
  const hh = /^([01]\d|2[0-3]):[0-5]\d$/;
  const v = {
    sep_active: bool(b.sep_active),
    client_choisit_heure: bool(b.client_choisit_heure),
    client_choisit_responsable: bool(b.client_choisit_responsable),
    duree_rdv: Number(b.duree_rdv),
    ecart_min: Number(b.ecart_min),
    heure_ouverture: t(b.heure_ouverture),
    heure_fermeture: t(b.heure_fermeture),
    pause_debut: t(b.pause_debut),
    pause_fin: t(b.pause_fin),
  };
  if (!Number.isInteger(v.duree_rdv) || v.duree_rdv < 5 || v.duree_rdv > 480) return { error: 'Durée d’un rendez-vous : entre 5 et 480 minutes.' };
  if (!Number.isInteger(v.ecart_min) || v.ecart_min < 0 || v.ecart_min > 240) return { error: 'Écart entre deux rendez-vous : entre 0 et 240 minutes.' };
  if (!hh.test(v.heure_ouverture || '') || !hh.test(v.heure_fermeture || '')) return { error: 'Heures d’ouverture et de fermeture obligatoires (format 08:00).' };
  if (toMin(v.heure_fermeture) <= toMin(v.heure_ouverture)) return { error: 'L’heure de fermeture doit être après l’heure d’ouverture.' };
  if ((v.pause_debut == null) !== (v.pause_fin == null)) return { error: 'Pause : indiquez le début ET la fin, ou laissez les deux vides.' };
  if (v.pause_debut != null) {
    if (!hh.test(v.pause_debut) || !hh.test(v.pause_fin)) return { error: 'Heures de pause invalides (format 12:00).' };
    if (toMin(v.pause_fin) <= toMin(v.pause_debut)) return { error: 'La fin de la pause doit être après son début.' };
    if (toMin(v.pause_debut) < toMin(v.heure_ouverture) || toMin(v.pause_fin) > toMin(v.heure_fermeture)) return { error: 'La pause doit être comprise dans les heures d’ouverture.' };
  }
  const p = slotParams({ ...v, sep_active: 1 });
  if (!grid(p).length) return { error: 'Avec ces horaires, aucun rendez-vous ne tient dans la journée.' };
  return { value: v };
}

module.exports = { toMin, toHHMM, slotParams, grid, clash, withinHours, freeSlots, validateSlotSettings };
