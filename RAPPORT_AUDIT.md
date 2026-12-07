# Rapport d'audit — gestion_rdv (meet.rgzsarl.tech)

Date : 7 décembre 2026. Périmètre : backend Node.js/Express, base MySQL, emails SMTP, page publique et espace
admin, déploiement Coolify. Tous les tests ont été exécutés sur une **copie locale** (base et API locales) ; la
production n'a été que lue (état, journaux, en-têtes, WebSocket) sauf le changement du code admin demandé.

## 1. Verdict

**Prêt pour la production à l'échelle d'un cabinet / service (jusqu'à environ 500–700 personnes actives en même
temps)** : aucune faille connue, aucun doublon ni chevauchement ni dépassement du maximum dans aucun test, y compris
à 10 000 utilisateurs simulés, 0 erreur serveur.

**Pas prêt pour 10 000 utilisateurs *simultanés* avec des temps de réponse corrects** sur l'architecture actuelle
(un seul processus Node) : à 10 000, l'application reste juste et ne tombe pas, mais répond en 9 s (médiane) à
29 s (p95). Tenir cette charge demande une décision d'architecture (Redis + plusieurs processus, §9).

## 2. Séparation automatique des rendez-vous

### Avant (analyse de la phase 0)
- Le client choisissait **uniquement un jour** ; l'heure était fixée par l'admin à l'acceptation.
- Le « +30 min » n'était qu'une **suggestion dans le navigateur de l'admin** (fin du dernier rendez-vous accepté
  + 30 min, valeur écrite en dur) : perdue au rechargement, ignorant la date et le responsable, jamais imposée.
- Côté serveur : seule règle « pas de chevauchement pour un même responsable » — pas d'heures d'ouverture, pas de
  pause, pas d'écart (10:00–10:30 puis 10:30 accepté ; 03:00 du matin accepté).
- Le maximum par jour comptait les demandes, sans lien avec les heures ni le nombre de responsables.
- **Bug prouvé** : deux acceptations simultanées qui se chevauchent étaient acceptées toutes les deux
  (4 chevauchements sur 5 essais).

### Après (réglages admin, rubrique « Créneaux & responsables »)
- Interrupteurs : **séparation automatique**, **le client choisit son heure**, **le client choisit son responsable**.
- Réglages : durée (10 min → 2 h), écart (0 → 60 min), début et fin de journée, pause facultative, avec aperçu.
- Chaque responsable actif a **son propre planning** : à la même heure, autant de clients que de responsables libres.
- Attribution automatique au responsable libre **le moins chargé** du jour (si le client ne choisit pas).
- Le **maximum par jour reste une limite globale** ; places affichées = min(maximum restant, créneaux libres).
- Changer un réglage **ne modifie jamais** un rendez-vous existant : ceux qui ne respectent plus les nouveaux
  réglages sont listés (avertissement).
- Désactivée par défaut : le fonctionnement d'avant est conservé tant que l'admin ne l'active pas.

Exemples (tests `U` et `P`) :

| Réglages | Créneaux obtenus |
|---|---|
| 30 min, écart 0, 8h–12h | 08:00, 08:30, … 11:30 (8 créneaux) |
| 30 min, écart 30 | 08:00, 09:00, 10:00, 11:00… |
| 30 min, écart 15, pause 12h–13h, 8h–17h | 08:00, 08:45, 09:30, 10:15, 11:00, 13:15, 14:00, 14:45, 15:30, 16:15 |
| 10h30 réservé, écart 30 min | 10:45 refusé ; 11:30 accepté |

## 3. Interface admin

| Amélioration | Comment c'est testé |
|---|---|
| Œil afficher/masquer sur les 3 champs du code (libellé « Afficher / Masquer le code », clavier) | `admin-ui.inject.js` dans la vraie page (E1–E5) |
| « Changer le code » désactivé tant que les 3 champs ne sont pas remplis et identiques (8 car. min) | C1–C5 |
| « Enregistrer » désactivés sans modification, réactivés seulement si une valeur change | B1–B13 |
| « Bloquer » / « Ajouter la règle » selon la validité | P1–P4, R1–R6 |
| État « chargement », un seul envoi même en triple clic | B11 |
| Avertissement avant de quitter avec des modifications non enregistrées | B8, B10 |
| Connexion automatique animée (Vérification… → Connecté), secousse si erreur | navigateur réel (7/7) |
| Fin du clignotement à chaque clic (animations seulement au 1ᵉʳ affichage) | 0 animation rejouée sur 4 clics |
| Menu ☰ sur téléphone, champs date/heure iPhone qui débordaient | 0 débordement mesuré |
| Validation identique côté serveur | `validation.test.js` (25/25) |

## 4. Failles de sécurité

| # | Faille | Gravité | Fichier | Correction | Statut |
|---|---|---|---|---|---|
| S1 | Jeton admin dans `localStorage` (volable par un script) | Élevée | `frontend/index.html` | Cookie HttpOnly + SameSite=Strict + Secure | ✅ testé (S) |
| S2 | Pas de déconnexion côté serveur, sessions non révocables | Élevée | `server.js` | Table `admin_sessions` ; déconnexion et changement de code révoquent | ✅ |
| S3 | Pas de protection CSRF | Élevée (avec cookie) | `server.js` | Double soumission `X-CSRF-Token` sur toute modification | ✅ |
| S4 | Algorithme JWT non imposé | Moyenne | `server.js` | `algorithms: ['HS256']`, « none » refusé | ✅ |
| S5 | Code admin de 4 caractères | Moyenne | `server.js` | 8 caractères minimum, bcrypt coût 12 ; code en ligne passé à 8 caractères | ✅ |
| S6 | Tentatives de connexion peu limitées, non journalisées | Moyenne | `server.js` | 10 échecs / 15 min / IP puis blocage ; journal `[sécurité]` | ✅ |
| S7 | Pas d'en-têtes de sécurité | Moyenne | `server.js` | helmet (CSP, frame-ancestors none, nosniff, HSTS) | ✅ |
| S8 | CORS « * » par défaut | Moyenne | `server.js` | Même origine uniquement (+ `FRONTEND_ORIGIN`) | ✅ |
| S9 | Validation serveur absente (dates inversées, « abc » → 1, règles vides) | Moyenne | `validate.js` | Validation de toutes les routes admin et publiques | ✅ |
| S10 | Courses : chevauchements à l'acceptation | Élevée (intégrité) | `server.js` | Verrous + mise à jour conditionnelle + UNIQUE en base | ✅ 0/20 |
| S11 | Robots / spam du formulaire | Faible | `server.js` | Limite 20 demandes/h/IP + champ piège ; pas de captcha (service externe) | ✅ |
| S12 | Dépendances vulnérables (4, dont 1 critique) | Élevée | `package.json` | `npm audit` : **0** en production | ✅ |
| S13 | Erreurs 500 sur date impossible / mois invalide | Faible | `server.js` | 400 avec message clair | ✅ |
| S14 | Code admin (ancien code local) écrit dans un commentaire publié sur GitHub | Moyenne | `server.js` (historique) | Retiré des fichiers ; le code en ligne était différent et a été changé | ⚠️ reste dans l'historique git |
| S15 | Motif des congés : affiché sans échappement | Faible | `index.html` | Échappé | ✅ |

Points vérifiés sans faille : requêtes **paramétrées** partout ; XSS (noms piégés affichés comme texte, vérifié dans
un vrai navigateur) ; IDOR (le seul accès public à un rendez-vous passe par un code secret de 64 caractères,
toutes les routes par identifiant sont réservées à l'admin) ; secrets uniquement dans les variables Coolify ;
erreurs sans détail technique. Liens d'annulation : à usage unique (un 2ᵉ clic est refusé), ils expirent d'eux-mêmes
24 h avant le rendez-vous et ne donnent accès à aucune donnée personnelle.

Note : une seule alerte `npm audit` subsiste, dans **l'outil de test** `socket.io-client` (dépendance de développement,
jamais déployée).

## 5. Bugs corrigés

| Bug | Page | Cause | Correction | Statut |
|---|---|---|---|---|
| Course à l'acceptation (chevauchements) | Admin › Accepter | vérification hors verrou | verrou + mise à jour conditionnelle | ✅ |
| 50 réservations simultanées : 50 s, 40 « Serveur occupé » | Réservation | les requêtes en attente bloquaient tout le pool MySQL | file d'attente en mémoire puis verrous par jour/personne | ✅ 0,9 s |
| Réservation lente (attendait 2 emails) | Réservation, acceptation, annulation | envoi SMTP synchrone | file d'envoi en arrière-plan | ✅ |
| Calendrier visiteur figé tant que la fenêtre de réservation est ouverte | Page publique | rafraîchissement suspendu | rafraîchi en conservant la saisie | ✅ |
| Date impossible / mois invalide → 500 | API | validation de forme seulement | validation réelle | ✅ |
| Formulaire « Accepter » : suggestion +30 min fausse | Admin | calcul dans le navigateur | créneaux libres calculés par le serveur | ✅ |
| Responsable général en double dans la liste | Admin | doublon de fiche | filtré | ✅ |
| Champs date/heure qui débordent sur iPhone | Admin | largeur native Safari | style natif neutralisé | ✅ (à confirmer sur iPhone réel) |
| `todayIso` = 8 % du processeur | Serveur | formateur créé à chaque appel | formateurs créés une fois | ✅ |
| Arrêt brutal au redéploiement | Serveur | aucun gestionnaire SIGTERM | arrêt propre (requêtes et emails terminés) | ✅ |

Analyse statique (ESLint, règles recommandées) : **0 erreur** ; 10 avertissements sans effet (variables `e` non
utilisées dans des `catch`).

## 6. Temps réel

Solution : **Socket.IO** sur le même serveur (`/socket.io`). Les visiteurs reçoivent seulement « le planning a
changé » (aucune donnée personnelle) et rechargent ce qui les concerne ; les admins (session vérifiée à la
connexion WebSocket) reçoivent en plus les changements de l'admin ; un changement de code éjecte immédiatement les
autres sessions admin. Reconnexion et resynchronisation automatiques ; vérification de secours toutes les 15 s si
la connexion temps réel est coupée.

Preuves (`tests/realtime.browser.test.js`, 3 processus Chromium indépendants, profils et cookies séparés, pilotés
en temps réel) : réservation d'un visiteur visible chez un autre visiteur en ~0,5 s et chez l'admin en ~0,6–1 s ;
blocage d'un jour par l'admin visible chez le visiteur en ~0,5 s ; reconnexion après coupure en ~0,2 s.
**Production** : connexion WebSocket établie à travers Traefik (`transport: websocket`).

## 7. Concurrence

| Essai | Tentatives | Réussites | Doublons | Chevauchements | Maximum dépassé |
|---|---|---|---|---|---|
| Même créneau, 1 responsable | 2 / 10 / 50 / 100 | 1 / 1 / 1 / 1 | 0 | 0 | 0 |
| Même créneau, 2 responsables | 10 / 50 | 2 / 2 | 0 | 0 | 0 |
| Même créneau, 3 responsables | 100 | 3 | 0 | 0 | 0 |
| Même jour, maximum 3 | 100 | 3 | 0 | – | 0 |
| 3ᵉ et 4ᵉ en même temps, maximum 3 | 2 | 1 | 0 | 0 | 0 |
| Deux admins, horaires qui se chevauchent | 20 × 2 | 20 | 0 | **0** | – |
| Même personne, 5 jours en même temps | 5 | 1 | 0 | – | – |
| Charge 100 → 10 000 utilisateurs | 465–480 réservations par palier | – | **0** | **0** | **0** |

Garanties : verrous par jour et par personne (en mémoire et MySQL `GET_LOCK`, ordre constant), contrainte UNIQUE
(responsable, date, heure), mises à jour conditionnelles, verrouillage optimiste (versions) entre admins.
Règle « même email depuis deux appareils au même instant » : une seule demande passe, l'autre reçoit
« Vous avez déjà une demande en cours ».

## 8. Scénarios

147 scénarios numérotés dans `SCENARIOS.md`, tous automatisés. Dernier passage complet des séries :
slots.unit 29/29 · regression 20/20 · validation 25/25 · security 27/27 · concurrency 6/6 · planning 52/52 ·
realtime.browser 11/11 · scenarios.extra 25/25 · interface admin 33/33 · connexion 7/7 — **0 échec, 0 trace d'erreur serveur**.

## 9. Charge

Conditions : **PC local** (4 cœurs, 11 Go) faisant tourner en même temps le serveur, MySQL et le générateur de
charge (`tests/load.js`, parcours réels : calendrier → créneaux → 15 % de réservations → annulations, 1 à 3 s de
réflexion, WebSockets ouverts). Les chiffres sont donc prudents.

| Utilisateurs | Avant optimisation p95 | Après : req/s | p50 | p95 | p99 | Réservation p95 | Erreurs | CPU (1 cœur) | RAM |
|---|---|---|---|---|---|---|---|---|---|
| 100 | 382 ms (résa 1,6 s) | 98 | 10 ms | **73 ms** | 151 ms | 221 ms | 0 % | 54 % | 151 Mo |
| 1 000 | 22,5 s (résa 78 s) | 506 | 113 ms | 2,8 s | 7,4 s | 5,4 s | 0 % | 94 % | 298 Mo |
| 5 000 | – | 581 | 4,6 s | 14,8 s | 33 s | 40 s | 0 % | 91 % | 383 Mo |
| 10 000 | – | 561 | 8,9 s | 28,8 s | 54 s | 55 s | 0 % | 86 % | 454 Mo |

**Endurance 30 min** (300 utilisateurs + 300 WebSockets) : 537 349 requêtes, p50 2 ms, p95 11 ms, p99 75 ms,
0 erreur, 0 doublon, 0 chevauchement ; mémoire du serveur 229 Mo → 232 Mo sur 25 min (**pas de fuite**).

Connexions MySQL : 17 au maximum (limite du serveur : 151). Après chaque palier : 0 doublon, 0 chevauchement,
maximum journalier jamais dépassé.

**Capacité réelle** : un processus Node plafonne à ~550 requêtes/s. Avec une action toutes les ~2 s par personne,
cela donne **~500–700 personnes actives en même temps** avec des réponses rapides (p95 < 1 s). Le VPS (4 cœurs,
15 Go) partage ses ressources avec 24 autres conteneurs.

**Pour 10 000 utilisateurs simultanés** (décision à prendre, non faite) :
1. **Redis** (nouveau service Coolify) pour diffuser les événements Socket.IO entre plusieurs processus
   (`@socket.io/redis-adapter`), partager le cache et la limitation des tentatives ;
2. **plusieurs processus / répliques Node** (4 sur ce VPS = ~4× la capacité) derrière Traefik ; l'intégrité reste
   garantie par les verrous MySQL et la contrainte UNIQUE ;
3. au-delà de ~2 500–3 000 personnes actives : un 2ᵉ serveur ou un VPS plus puissant, MySQL sur une machine dédiée.

## 10. Migrations de base

Selon ta demande, les migrations restent **automatiques au démarrage** (`backend/db-migrate.js`, idempotent, déjà
appliqué en production). Ordre :
1. statut `cancelled`, colonnes `cancel_token`, `cancelled_at` ;
2. table `admin_sessions` ;
3. colonnes de paramètres des créneaux dans `settings` + `version` / `slots_version` ;
4. colonne `version` dans `responsables`, `blocked_dates`, `date_overrides` ;
5. clé étrangère `bookings.responsable_id` → `ON DELETE RESTRICT` (responsables désactivés, jamais supprimés) ;
6. colonne calculée `bookings.slot_key` + index UNIQUE (responsable, date, heure) ;
7. emails en minuscules + colonne calculée indexée `bookings.tel8` ;
8. index `(date, status)`, `email`, `(responsable_id, date)`.

## 11. Protocole de test avec deux PC séparés

**En local (même réseau Wi-Fi)**
1. PC 1 (serveur) : `cd backend && npm start`. Repérer son adresse : `hostname -I` (ici `192.168.100.175`).
2. Autoriser le port 4000 si un pare-feu est actif : `sudo ufw allow 4000/tcp`.
3. PC 2 : ouvrir `http://192.168.100.175:4000/` (visiteur). PC 1 : ouvrir `http://192.168.100.175:4000/admin`
   (pas `localhost`, pour être dans les mêmes conditions) et se connecter.
4. Sur PC 2, réserver un jour (ou un horaire si « le client choisit son heure » est activé).
   Attendu sur PC 1, **sans recharger**, en moins de 2 s : pastille « Rendez-vous » +1, ligne dans le tableau,
   notification « 1 nouvelle demande », titre de l'onglet « (1) Admin… ».
5. Sur PC 1, bloquer ce jour. Attendu sur PC 2 sans recharger : le jour passe « Fermé », le bandeau apparaît.
6. Ouvrir la même page sur un téléphone (même Wi-Fi) et refaire 4–5.
7. Coupure : couper le Wi-Fi du PC 2 10 s, réserver depuis le téléphone, rallumer le Wi-Fi : PC 2 se met à jour seul.

**En ligne (meet.rgzsarl.tech)**
1. PC 1 : `https://meet.rgzsarl.tech/admin` ; PC 2 et un téléphone en 4G : `https://meet.rgzsarl.tech/`.
2. Refaire les étapes 4 à 7 avec une adresse email de test à toi ; supprimer ensuite la demande de test dans l'admin.
3. Changement de code : connecter l'admin sur deux appareils, changer le code sur l'un : l'autre est déconnecté
   immédiatement avec un message.

## 12. Points non résolus, recommandations, checklist

**Non résolus / à décider**
- Montée à 10 000 utilisateurs simultanés : Redis + plusieurs processus (§9) — **ton accord est nécessaire**.
- Captcha : non ajouté (service externe type hCaptcha/Turnstile) ; protection actuelle : limite par IP + champ piège.
- `script-src 'unsafe-inline'` dans la CSP : nécessaire tant que la page utilise des `onclick="…"` dans le HTML.
- L'ancien code admin local apparaît dans l'historique git public (le code en ligne était différent) : nettoyage de
  l'historique possible sur demande.
- Suppression automatique des données après 12 mois (annoncée dans la politique de confidentialité) : pas encore codée.
- Le rendu iPhone a été corrigé pour Safari mais vérifié dans Chromium : **à confirmer sur un iPhone réel**.

**Checklist de mise en ligne**
- [ ] Variables Coolify : `DATABASE_URL`, `JWT_SECRET` (≥ 32 caractères aléatoires), `ADMIN_CODE`, `SMTP_*`, `MAIL_FROM`.
- [ ] Email du responsable renseigné dans Réglages généraux (sinon aucune notification).
- [ ] Responsables à jour dans « Créneaux & responsables » (désactiver ceux qui ne reçoivent pas).
- [ ] Choisir le mode : jour seul (actuel) ou « le client choisit son heure ».
- [ ] Sauvegardes de la base activées dans Coolify.
- [ ] Après chaque déploiement : journaux « Base de données : schéma vérifié », « SMTP OK », « API démarrée ».
- [ ] Faire une réservation de test complète (demande → email → acceptation → email → annulation).
