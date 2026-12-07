# Matrice de scénarios — gestion_rdv

Chaque scénario est **automatisé** (dossier `tests/`, voir `tests/README.md`) et a été exécuté contre l'API et la base
**locales** (jamais la production). Colonne « Test » : fichier qui le vérifie. Statut au dernier passage complet :
✅ réussi · ❌ échec (aucun à ce jour). Les scénarios marqués 🔁 ont d'abord échoué : le défaut a été corrigé puis re-testé.

Légende des fichiers : `R` regression · `V` validation · `S` security · `C` concurrency · `P` planning ·
`U` slots.unit · `T` realtime.browser · `X` scenarios.extra · `I` admin-ui.inject · `L` load.

## 1. Réservation et règles anti-abus

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 1 | Demande valide (jour seul) | 201 | 201 | R |
| 2 | Même personne, 2ᵉ demande | 409 « une seule à la fois » | 409 | R |
| 3 | Email invalide | 400 | 400 | R |
| 4 | Date passée | 400 | 400 | R |
| 5 | Même téléphone écrit autrement, autre email | refusé (même personne) | 409 | P (annulation) / R |
| 6 | Email en MAJUSCULES déjà utilisé | refusé | 409 | P |
| 7 | Refusé un jour → redemande le même jour (autre nom) | 409 `DEJA_TRAITE_CE_JOUR` | 409 | R |
| 8 | Refusé un jour → demande un autre jour | 201 | 201 | P |
| 9 | Déjà accepté un jour → redemande ce jour | 409 | 409 | P |
| 10 | Annulé par le client → redemande le même jour | 201 | 201 | P |
| 11 | 2 annulations en 30 jours → 3ᵉ demande | 409 `TROP_ANNULATIONS` | 409 | P |
| 12 | … contournement autre email, même téléphone | 409 | 409 | P |
| 13 | Annulations de plus de 30 jours | réservation de nouveau possible | 201 | P |
| 14 | Robot (champ piège rempli) | refusé | 400 | X |
| 15 | Dimanche fermé | aucun créneau, demande refusée | 0 créneau | P |
| 16 | Hier (heure du Bénin) | « Date passée » | 400 | X |
| 17 | Date impossible 2028-13-45 | 400 | 400 🔁 (était 500) | X |
| 18 | Mois invalide dans le calendrier | 400 | 400 🔁 (était 500) | X |

## 2. Créneaux et séparation automatique

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 19 | Durée 30, écart 0, 8h–12h | 8 créneaux, dernier 11:30 | conforme | U |
| 20 | Durée 30 + écart 30 | un créneau par heure | conforme | U, P |
| 21 | Écart 15 | pas de 45 min | conforme | U |
| 22 | Dernier créneau doit finir avant la fermeture | 10:00 dernier (fin 11:00) | conforme | U |
| 23 | Pause 10h–11h | aucun créneau dedans | conforme | U |
| 24 | Créneau qui déborde sur la pause | exclu | conforme | U |
| 25 | Séparation désactivée | aucun créneau, choix du jour seul | conforme | U, P |
| 26 | 10h30 réservé, tentative 10h45 avec écart 30 | refusé | 409 | U, P |
| 27 | 10h30 réservé, 11h30 avec écart 30 | accepté | 200 | U, P |
| 28 | Écart 0, rendez-vous collés | accepté | conforme | U |
| 29 | Écart 1 min, rendez-vous collés | refusé | conforme | U |
| 30 | Grille visible par le visiteur | 8 créneaux 08:00 → 11:30 | conforme | P |
| 31 | Noms des responsables quand le client ne choisit pas | jamais exposés | conforme | P |
| 32 | Réservation sans heure alors qu'elle est obligatoire | 400 | 400 | P |
| 33 | Heure hors grille (08:10) | 409 | 409 | P |
| 34 | Créneau pris → plus proposé | disparu | conforme | P |
| 35 | 2ᵉ personne sur le même créneau (1 responsable) | « Ce créneau vient d'être réservé » + créneaux libres | conforme | P |
| 36 | Admin : 07:00 avant l'ouverture | refusé | 409 | P |
| 37 | Admin : horaire hors grille mais dans les heures | accepté | conforme | U |
| 38 | Aujourd'hui à 10:10 | premier créneau proposé 10:30 | conforme | U |
| 39 | Après 23:45 | plus aucun créneau | conforme | X |
| 40 | Dernier créneau avant minuit | 23:00–23:30, pas de débordement | conforme | X |
| 41 | Aucun responsable | aucun créneau | conforme | U |
| 42 | Le client choisit son responsable | 2 proposés, nom seul (jamais l'email) | conforme | P |
| 43 | Responsable choisi déjà pris | 409 | 409 | P |
| 44 | Autre responsable libre à la même heure | 201 | 201 | P |
| 45 | Responsable inexistant | refusé | 409 | P |
| 46 | Responsable dédié d'une règle spéciale | attribué même s'il est inactif | conforme | P |
| 47 | Un seul responsable dédié ce jour-là | 2ᵉ personne sur le même créneau refusée | 409 | P |
| 48 | Écart 30 → 60 avec rendez-vous existants | rendez-vous conservés, avertissements | conforme | P |
| 49 | Ouverture déplacée à 11:00 | rendez-vous du matin signalés « hors horaires » | conforme | P |
| 50 | Aucun rendez-vous existant modifié ni perdu | identiques avant/après | conforme | P |
| 51 | Retour au mode « jour seul » | demande sans heure acceptée | 201 | P |
| 52 | Règle spéciale (max 1) ajoutée sur un jour déjà à 2 demandes | demandes conservées, plus aucune nouvelle, « Complet » | conforme | X |

## 3. Validation des réglages

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 53 | Fermeture avant ouverture | 400 | 400 | U, P |
| 54 | Pause incomplète | 400 | 400 | U |
| 55 | Pause hors horaires | 400 | 400 | U |
| 56 | Durée 0 / écart négatif | 400 | 400 | U |
| 57 | « Le client choisit son heure » sans séparation | 400 | 400 | U |
| 58 | Journée trop courte pour un rendez-vous | 400 | 400 | U |
| 59 | Réglages : corps vide / champ manquant | 400 | 400 | V |
| 60 | Maximum « abc », 0, 1,5 | 400 | 400 | V |
| 61 | Email du responsable invalide | 400 | 400 | V |
| 62 | Jour « 9 », 7 jours fermés, injection SQL dans les jours | 400 | 400 | V |
| 63 | Nom de 500 caractères | 400 | 400 | V |
| 64 | Période : vide, 2027-02-30, format FR, fin avant début, motif 500 car. | 400 | 400 | V |
| 65 | Identifiant d'URL non numérique | 404 | 404 | V |
| 66 | Règle : date seule, email invalide, maximum négatif ou texte, fin avant début | 400 | 400 | V |
| 67 | Règle valide | 201 | 201 | V |
| 68 | Filtres de la liste admin invalides | 400 | 400 | (correction phase 8) |

## 4. Concurrence (demandes simultanées)

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 69 | 2 personnes, même créneau, 1 responsable | 1 réussite | 1, 0 doublon | P |
| 70 | 10 personnes, 1 responsable | 1 réussite | 1 | P |
| 71 | 50 personnes, 1 responsable | 1 réussite | 1 🔁 (lenteur corrigée) | P |
| 72 | 100 personnes, 1 responsable | 1 réussite | 1 | P |
| 73 | 10 personnes, 2 responsables | 2 réussites | 2 | P |
| 74 | 50 personnes, 2 responsables | 2 réussites | 2 | P |
| 75 | 100 personnes, 3 responsables | 3 réussites | 3 | P |
| 76 | 3ᵉ et 4ᵉ rendez-vous en même temps, maximum 3 | une seule passe | 3 au total | P |
| 77 | 100 personnes, même jour, maximum 3 (jour seul) | 3 réussites, 97 « Journée complète » | conforme | C |
| 78 | Même personne sur 5 jours en même temps | 1 seule demande | 1 | C |
| 79 | Double clic (deux envois identiques) | 1 seul rendez-vous | 1 | C |
| 80 | Deux admins acceptent des horaires qui se chevauchent | 0 chevauchement | 0/20 🔁 (avant : 4/5) | C |
| 81 | Blocage du jour pendant 10 réservations | réservations antérieures conservées, plus rien ensuite | conforme | P |
| 82 | Annulation pendant qu'un autre prend le créneau | au plus 1 rendez-vous actif | conforme | P |
| 83 | Rétablir une demande dont le créneau a été repris | rétablie sans heure, message | conforme | P |
| 84 | Deux admins modifient les paramètres des créneaux | le 2ᵉ reçoit 409 (version) | 409 | P |
| 85 | Deux admins modifient le même responsable | le 2ᵉ reçoit 409 | 409 | P |
| 86 | Actualisation de la page pendant l'envoi | jamais de doublon | 1 demande, renvoi → 409 | X |
| 87 | Connexion lente (2 s) | bouton bloqué pendant l'envoi | conforme | X |

## 5. Sécurité

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 88 | Mauvais code | 401 | 401 | S |
| 89 | Bon code | cookie HttpOnly + SameSite=Strict, aucun jeton dans la réponse | conforme | S |
| 90 | Route admin sans session | 401 | 401 | S, V |
| 91 | Modification sans / avec faux jeton CSRF | 403 | 403 | S |
| 92 | Jeton « alg: none » | 401 | 401 | S |
| 93 | Jeton signé avec un autre secret | 401 | 401 | S |
| 94 | Jeton valide mais session inconnue | 401 | 401 | S |
| 95 | Cookie réutilisé après déconnexion | 401 (révoqué côté serveur) | 401 | S |
| 96 | Session expirée | 401, reconnexion demandée | 401 | X |
| 97 | Nouveau code de moins de 8 caractères | 400 | 400 | S |
| 98 | Code actuel faux au changement | 400 | 400 | S |
| 99 | Changement du code : autre session admin | déconnectée (HTTP et temps réel) | conforme | S, P |
| 100 | 10 codes faux puis 11ᵉ (même IP) | 429, bloqué 15 min | 429 | S |
| 101 | En-têtes : CSP, frame-ancestors, nosniff, pas de X-Powered-By | présents | conforme | S |
| 102 | Origine étrangère (CORS) | refusée | conforme | S |
| 103 | Corps de 50 Ko | 413 | 413 | S |
| 104 | JSON mal formé | 400 (pas 500) | 400 | S |
| 105 | Injection SQL dans les champs | rejetée | 400 | S |
| 106 | Texte piégé `<script>` / `<img onerror>` dans un nom, affiché dans l'admin | affiché comme texte, rien d'exécuté | conforme | X |
| 107 | Lien d'annulation : code inconnu / mal formé | 404 | 404 | R |
| 108 | Consultation du lien (antivirus) | n'annule rien | conforme | R |
| 109 | 2ᵉ clic sur « Confirmer l'annulation » | 409 | 409 | R |
| 110 | Données sensibles dans la page d'annulation | aucune (ni email, ni téléphone) | conforme | R |
| 111 | Périodes bloquées publiques | dates et motif uniquement | conforme | R |
| 112 | Noms des responsables côté visiteur | nom seul, jamais l'email | conforme | P |

## 6. Interface admin

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 113 | « Enregistrer » sans modification | désactivé | conforme | I |
| 114 | Modification puis retour à la valeur d'origine | de nouveau désactivé | conforme | I |
| 115 | Email invalide / maximum 0 | désactivé | conforme | I |
| 116 | Jour fermé coché puis décoché | activé puis désactivé | conforme | I |
| 117 | Avertissement de sortie avec modifications | présent, absent sans modification | conforme | I |
| 118 | Triple clic sur « Enregistrer » | 1 seul envoi | 1 | I |
| 119 | Après enregistrement réussi | désactivé | conforme | I |
| 120 | Œil : 3 boutons, codes masqués par défaut | conforme | conforme | I |
| 121 | Œil : clic → affiché, « Masquer le code » ; 2ᵉ clic → masqué | conforme | conforme | I |
| 122 | Œil au clavier (focus) | atteignable | conforme | I |
| 123 | « Changer le code » : vide, incomplet, différent, trop court, correct | désactivé ×4 puis activé | conforme | I |
| 124 | « Bloquer » : sans date, fin avant début, valide | conforme | conforme | I |
| 125 | « Ajouter la règle » : date seule, avec maximum, email invalide, email valide, fin avant début | conforme | conforme | I |
| 126 | Connexion automatique dès 8 caractères, animation | vérification → coche verte | conforme | login (navigateur) |
| 127 | Mauvais code de 8 caractères | secousse + message | conforme | login (navigateur) |
| 128 | Aucun jeton lisible par la page | ni cookie lisible, ni localStorage | conforme | login (navigateur) |
| 129 | Clics répétés dans l'admin | aucune animation rejouée (plus de clignotement) | 0 | login (navigateur) |

## 7. Temps réel (clients séparés)

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 130 | 3 navigateurs séparés (profils, cookies, sessions isolés) | cookies non partagés | conforme | T |
| 131 | Visiteur B réserve → places mises à jour chez le visiteur A | sans recharger | ~0,5 s | T |
| 132 | Visiteur B réserve → demande visible chez l'admin + titre de l'onglet | sans recharger | ~0,6–1 s | T |
| 133 | Créneau pris → libres décrémentés chez A | conforme | conforme | T |
| 134 | Admin bloque le jour → plus d'horaire chez A, jour « Fermé » | sans recharger | ~0,5 s 🔁 | T |
| 135 | Socket : visiteur ne reçoit pas le canal admin | conforme | conforme | P |
| 136 | Coupure réseau puis reconnexion | resynchronisation automatique | ~0,2 s | X |
| 137 | Aucune erreur JavaScript dans les navigateurs | 0 | 0 | T |

## 8. Pages et appareils

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 138 | `/` en 390 px | contenu, pas de défilement horizontal, 0 erreur JS | conforme | X |
| 139 | `/admin` en 390 px | idem | conforme | X |
| 140 | `/` en 1366 px | idem | conforme | X |
| 141 | `/admin` en 1366 px | idem | conforme | X |
| 142 | Champs date/heure sur téléphone (Créneaux, Congés, Règles) | aucun champ ne déborde | 0 débordement 🔁 | (mesure navigateur) |

## 9. Charge (local)

| # | Scénario | Attendu | Obtenu | Test |
|---|---|---|---|---|
| 143 | 100 utilisateurs + 100 WebSockets | 0 erreur, intégrité | p95 73 ms, 0 erreur, 0 doublon | L |
| 144 | 1 000 utilisateurs + 500 WebSockets | intégrité | p95 2,8 s, 0 erreur, 0 doublon | L |
| 145 | 5 000 utilisateurs + 1 000 WebSockets | intégrité | p95 14,8 s, 0 erreur, 0 doublon | L |
| 146 | 10 000 utilisateurs + 2 000 WebSockets | intégrité | p95 28,8 s, 0 erreur, 0 doublon | L |
| 147 | Endurance 30 min (300 utilisateurs) | stable, pas de fuite mémoire | 537 349 requêtes, p95 11 ms, 0 erreur, mémoire 229 → 232 Mo | L |
