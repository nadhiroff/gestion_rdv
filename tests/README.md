# Tests

Toujours contre l'API **locale** (`cd backend && npm start`, port 4000) et la base **locale** — jamais la production.
Les données de test portent des noms reconnaissables (`TESTREG`, `__VAL__`…) et sont supprimées à la fin.

| Fichier | Contenu | Lancer |
|---|---|---|
| `regression.test.js` | Réservation, une demande par personne, maximum sous concurrence, refus / même jour / rétablir, acceptation et conflit, annulation, API publiques | `ADMIN_CODE_TEST=xxxx node tests/regression.test.js` |
| `validation.test.js` | Validation serveur des routes admin (réglages, périodes, règles spéciales, accès sans connexion) | `ADMIN_CODE_TEST=xxxx node tests/validation.test.js` |
| `responsables-delete.test.js` | Suppression d’un responsable : refus si rendez-vous à venir, responsable général ou règle spéciale ; historique conservé | `ADMIN_CODE_TEST=xxxx node tests/responsables-delete.test.js` |
| `idle.test.js` | Déconnexion admin après 30 min d’inactivité (les actualisations automatiques ne prolongent pas la session) | `ADMIN_CODE_TEST=xxxx node tests/idle.test.js` |
| `civilite.test.js` | Civilité M./Mme (client, responsables, emails), responsable général non supprimable, jour « Terminé », réglages de créneaux indépendants | `ADMIN_CODE_TEST=xxxx MAILS=mails.json node tests/civilite.test.js` |
| `responsable-defaut.test.js` | Responsable par défaut : prénom et nom séparés, étoile, synchronisation Réglages ↔ liste, désactivation et suppression bloquées | `ADMIN_CODE_TEST=xxxx node tests/responsable-defaut.test.js` |
| `annulation.test.js` | Annulation : délai (25 h / 23 h / passé / demande sans heure), limite (motif distinct), règles réglées par l’admin, 0 = illimité | `ADMIN_CODE_TEST=xxxx node tests/annulation.test.js` |
| `jours-feries.test.js` | Jours fériés ajoutés par l’admin : annuel / une fois, doublons, validation, accès, suppression, aucun blocage automatique | `ADMIN_CODE_TEST=xxxx node tests/jours-feries.test.js` |
| `admin-ui.inject.js` | Interface admin : boutons désactivés, œil des codes, anti double clic, avertissement de sortie | script injecté dans la page admin connectée (Chromium headless) |

- `ADMIN_CODE_TEST` : **obligatoire**, code admin de la base locale. Ne jamais l'écrire dans un fichier du dépôt.
- `API` : facultatif, `http://localhost:4000` par défaut.
