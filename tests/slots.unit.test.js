// Tests unitaires du moteur de créneaux (sans base). Lancer : node tests/slots.unit.test.js
const S = require('../backend/slots');
let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ÉCHEC ') + l); };
const P = (o) => S.slotParams({ sep_active: 1, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '12:00', ...o });
const H = (p) => S.grid(p).map(S.toHHMM);

console.log('Grille');
ok(H(P({})).join(',') === '08:00,08:30,09:00,09:30,10:00,10:30,11:00,11:30', 'durée 30, écart 0, 08h–12h → 8 créneaux, dernier 11:30');
ok(H(P({ ecart_min: 30 })).join(',') === '08:00,09:00,10:00,11:00', 'durée 30 + écart 30 → toutes les heures');
ok(H(P({ ecart_min: 15 })).join(',') === '08:00,08:45,09:30,10:15,11:00', 'écart 15 → pas de 45 min');
ok(H(P({ duree_rdv: 60, ecart_min: 0, heure_fermeture: '11:30' })).join(',') === '08:00,09:00,10:00', 'dernier créneau doit finir avant la fermeture (10:00–11:00, pas 11:00–12:00)');
ok(!H(P({ pause_debut: '10:00', pause_fin: '11:00' })).some((h) => h >= '10:00' && h < '11:00'), 'pause 10h–11h : aucun créneau dedans');
ok(H(P({ pause_debut: '10:15', pause_fin: '10:45' })).includes('09:30') && !H(P({ pause_debut: '10:15', pause_fin: '10:45' })).includes('10:00') && !H(P({ pause_debut: '10:15', pause_fin: '10:45' })).includes('10:30'), 'créneau qui déborde sur la pause exclu');
ok(S.grid(S.slotParams({ sep_active: 0, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '12:00' })).length > 0 && S.freeSlots(S.slotParams({ sep_active: 0, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '12:00' }), [], [{ id: 1 }]).length === 0, 'séparation désactivée → aucun créneau proposé');

console.log('Écart et chevauchement (exemple du cahier des charges)');
const p30 = P({ ecart_min: 30, heure_fermeture: '17:00' });
ok(S.clash(S.toMin('10:45'), 30, S.toMin('10:30'), 30, 30) === true, '10h30 réservé, tentative 10h45 avec écart 30 → refusé');
ok(S.clash(S.toMin('11:30'), 30, S.toMin('10:30'), 30, 30) === false, '10h30 réservé, 11h30 (fin 11h00 + écart 30) → accepté');
ok(S.clash(S.toMin('10:00'), 30, S.toMin('10:30'), 30, 0) === false, 'écart 0 : 10:00–10:30 puis 10:30 → accepté (collé)');
ok(S.clash(S.toMin('10:00'), 30, S.toMin('10:30'), 30, 1) === true, 'écart 1 min : collé → refusé');

console.log('Plusieurs responsables');
const R2 = [{ id: 1, nom: 'A' }, { id: 2, nom: 'B' }];
let fs = S.freeSlots(P({}), [{ responsable_id: 1, heure_debut: '09:00', duree: 30 }], R2);
ok(fs.find((x) => x.heure === '09:00').libres === 1 && fs.find((x) => x.heure === '09:00').responsables[0].id === 2, '09:00 pris par A → encore libre pour B');
fs = S.freeSlots(P({}), [{ responsable_id: 1, heure_debut: '09:00', duree: 30 }, { responsable_id: 2, heure_debut: '09:00', duree: 30 }], R2);
ok(!fs.some((x) => x.heure === '09:00'), '09:00 pris par A et B → plus proposé');
ok(fs.find((x) => x.heure === '08:30').libres === 2, '08:30 reste libre pour les deux');
ok(S.freeSlots(P({}), [], R2, { restantJour: 0 }).length === 0, 'maximum du jour atteint → aucun créneau');
ok(S.freeSlots(P({}), [], R2, { minStart: S.toMin('10:10') })[0].heure === '10:30', 'aujourd’hui à 10:10 → premier créneau 10:30');
ok(S.freeSlots(P({}), [], []).length === 0, 'aucun responsable → aucun créneau');

console.log('Horaires imposés à l’admin');
ok(S.withinHours(P({}), S.toMin('07:30'), 30) !== null, '07:30 avant l’ouverture → refusé');
ok(S.withinHours(P({}), S.toMin('11:45'), 30) !== null, '11:45–12:15 dépasse la fermeture → refusé');
ok(S.withinHours(P({ pause_debut: '10:00', pause_fin: '11:00' }), S.toMin('10:30'), 30) !== null, 'pendant la pause → refusé');
ok(S.withinHours(P({}), S.toMin('09:10'), 20) === null, '09:10 (hors grille mais dans les horaires) → accepté pour l’admin');

console.log('Validation des réglages');
const base = { sep_active: true, client_choisit_heure: true, client_choisit_responsable: false, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '17:00' };
ok(!S.validateSlotSettings(base).error, 'réglages valides');
ok(/après/.test(S.validateSlotSettings({ ...base, heure_fermeture: '07:00' }).error || ''), 'fermeture avant ouverture → refusé');
ok(/début ET la fin/.test(S.validateSlotSettings({ ...base, pause_debut: '12:00' }).error || ''), 'pause incomplète → refusé');
ok(/comprise/.test(S.validateSlotSettings({ ...base, pause_debut: '06:00', pause_fin: '07:00' }).error || ''), 'pause hors horaires → refusé');
ok(/Durée/.test(S.validateSlotSettings({ ...base, duree_rdv: 0 }).error || ''), 'durée 0 → refusé');
ok(/Écart/.test(S.validateSlotSettings({ ...base, ecart_min: -5 }).error || ''), 'écart négatif → refusé');
ok(!S.validateSlotSettings({ ...base, sep_active: false }).error && !S.validateSlotSettings({ ...base, client_choisit_heure: false, client_choisit_responsable: true }).error, 'réglages indépendants : heure sans séparation, responsable sans heure → acceptés');
ok(S.freeSlots(S.slotParams({ sep_active: 0, client_choisit_heure: 1, duree_rdv: 30, ecart_min: 0, heure_ouverture: '08:00', heure_fermeture: '10:00' }), [], [{ id: 1 }]).length === 4, 'le client choisit son heure sans séparation → 4 créneaux proposés');
ok(/aucun rendez-vous/.test(S.validateSlotSettings({ ...base, heure_ouverture: '08:00', heure_fermeture: '08:20' }).error || ''), 'journée trop courte pour un rendez-vous → refusé');
console.log(`\n${pass} réussis, ${fail} échoués`);
process.stdout.write('', () => process.exit(fail ? 1 : 0)); // attend l'écriture de la sortie (pipe)
