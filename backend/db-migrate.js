// Migrations idempotentes : ajoutent ce qui manque à une base existante, sans rien casser.
// Appelé au démarrage par db-init.js (Docker/Coolify) ET par server.js (développement local).
// MySQL 8 ne connaît pas « ADD COLUMN IF NOT EXISTS » : on vérifie donc dans information_schema.

async function columnExists(conn, table, column) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  return rows.length > 0;
}

async function migrate(conn) {
  const done = [];

  // 1. Statut « cancelled » (annulé par le client)
  const [[col]] = await conn.query(
    "SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bookings' AND COLUMN_NAME = 'status'"
  );
  if (col && !String(col.t).includes("'cancelled'")) {
    await conn.query("ALTER TABLE bookings MODIFY status ENUM('pending','accepted','rejected','cancelled') NOT NULL DEFAULT 'pending'");
    done.push('statut cancelled');
  }

  // 2. Code secret du lien d'annulation envoyé par email
  if (!(await columnExists(conn, 'bookings', 'cancel_token'))) {
    await conn.query('ALTER TABLE bookings ADD COLUMN cancel_token CHAR(64) NULL, ADD UNIQUE INDEX idx_cancel_token (cancel_token)');
    done.push('cancel_token');
  }

  // 3. Date d'annulation (sert à limiter le nombre d'annulations sur 30 jours)
  if (!(await columnExists(conn, 'bookings', 'cancelled_at'))) {
    await conn.query('ALTER TABLE bookings ADD COLUMN cancelled_at DATETIME NULL');
    done.push('cancelled_at');
  }

  // 4. Sessions admin (cookie) : permet de déconnecter une session ou toutes (changement de code)
  await conn.query(`CREATE TABLE IF NOT EXISTS admin_sessions (
    jti CHAR(32) PRIMARY KEY,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    revoked TINYINT(1) NOT NULL DEFAULT 0,
    ip VARCHAR(64) NULL,
    INDEX idx_expires (expires_at)
  )`);
  // 4 ter. Civilité (Monsieur / Madame) du client et du responsable : formules de politesse des emails
  for (const t of ['bookings', 'responsables']) {
    if (!(await columnExists(conn, t, 'civilite'))) {
      await conn.query(`ALTER TABLE ${t} ADD COLUMN civilite ENUM('M','Mme') NULL`);
      done.push(`${t}.civilite`);
    }
  }
  // 4 quater. Prénom du responsable (nom et prénom séparés) + responsable par défaut désigné par son identifiant
  if (!(await columnExists(conn, 'responsables', 'prenom'))) {
    await conn.query('ALTER TABLE responsables ADD COLUMN prenom VARCHAR(120) NULL AFTER id');
    done.push('responsables.prenom');
  }
  if (!(await columnExists(conn, 'settings', 'responsable_id'))) {
    await conn.query('ALTER TABLE settings ADD COLUMN responsable_id INT NULL');
    done.push('settings.responsable_id');
  }
  {
    // Rattache le responsable par défaut existant (nom / email des Réglages) à sa fiche, créée si besoin
    const [[st]] = await conn.query('SELECT responsable_id, responsable_nom, responsable_email FROM settings WHERE id = 1');
    if (st && !st.responsable_id && (st.responsable_nom || st.responsable_email)) {
      const e = String(st.responsable_email || '').trim().toLowerCase(), n = String(st.responsable_nom || '').trim();
      const [[f]] = e ? await conn.query('SELECT id FROM responsables WHERE LOWER(email) = ? ORDER BY id LIMIT 1', [e])
        : await conn.query('SELECT id FROM responsables WHERE nom = ? ORDER BY id LIMIT 1', [n]);
      let id = f && f.id;
      if (!id) id = (await conn.query('INSERT INTO responsables (nom, email, actif) VALUES (?, ?, TRUE)', [n || e, e]))[0].insertId;
      await conn.query('UPDATE settings SET responsable_id = ? WHERE id = 1', [id]);
      done.push('responsable par défaut rattaché à sa fiche');
    }
  }
  // 4 quinquies. Règles d'annulation réglables par l'admin (valeurs d'origine : 2 annulations / 30 jours, 24 h avant)
  for (const [c, def] of [['annul_max', 'INT NOT NULL DEFAULT 2'], ['annul_jours', 'INT NOT NULL DEFAULT 30'], ['annul_delai_h', 'INT NOT NULL DEFAULT 24']]) {
    if (!(await columnExists(conn, 'settings', c))) { await conn.query(`ALTER TABLE settings ADD COLUMN ${c} ${def}`); done.push('settings.' + c); }
  }
  // 4 sexies. Jours fériés ajoutés par l'admin (annuel = même date chaque année)
  await conn.query(`CREATE TABLE IF NOT EXISTS jours_feries (
    id INT AUTO_INCREMENT PRIMARY KEY,
    nom VARCHAR(120) NOT NULL,
    date DATE NOT NULL,
    annuel TINYINT(1) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  // 4 bis. Dernière activité réelle de l'admin : déconnexion automatique après 30 min d'inactivité
  if (!(await columnExists(conn, 'admin_sessions', 'last_active'))) {
    await conn.query('ALTER TABLE admin_sessions ADD COLUMN last_active DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP');
    done.push('admin_sessions.last_active');
  }

  // 5. Paramètres des créneaux (phase 2) + versions (verrouillage optimiste : un 2e admin est averti au lieu d'écraser)
  const settingCols = [
    ['sep_active', 'TINYINT(1) NOT NULL DEFAULT 0'],                 // séparation automatique activée
    ['client_choisit_heure', 'TINYINT(1) NOT NULL DEFAULT 0'],       // le client choisit son heure
    ['client_choisit_responsable', 'TINYINT(1) NOT NULL DEFAULT 0'], // le client choisit son responsable
    ['duree_rdv', 'SMALLINT NOT NULL DEFAULT 30'],                   // durée d'un rendez-vous (min)
    ['ecart_min', 'SMALLINT NOT NULL DEFAULT 0'],                    // écart entre deux rendez-vous (min)
    ['heure_ouverture', "TIME NOT NULL DEFAULT '08:00:00'"],
    ['heure_fermeture', "TIME NOT NULL DEFAULT '17:00:00'"],
    ['pause_debut', 'TIME NULL'],
    ['pause_fin', 'TIME NULL'],
    ['version', 'INT NOT NULL DEFAULT 1'],                           // réglages généraux
    ['slots_version', 'INT NOT NULL DEFAULT 1'],                     // paramètres des créneaux
  ];
  for (const [c, def] of settingCols) {
    if (!(await columnExists(conn, 'settings', c))) { await conn.query(`ALTER TABLE settings ADD COLUMN ${c} ${def}`); done.push('settings.' + c); }
  }
  for (const t of ['responsables', 'blocked_dates', 'date_overrides']) {
    if (!(await columnExists(conn, t, 'version'))) { await conn.query(`ALTER TABLE ${t} ADD COLUMN version INT NOT NULL DEFAULT 1`); done.push(t + '.version'); }
  }

  // 6. Unicité en base : un responsable ne peut pas avoir deux rendez-vous actifs à la même date et heure de début
  //    (colonne calculée : NULL pour les demandes sans heure / refusées / annulées, donc non concernées)
  if (!(await columnExists(conn, 'bookings', 'slot_key'))) {
    const [dups] = await conn.query(`SELECT responsable_id, date, heure_debut FROM bookings
      WHERE status IN ('pending','accepted') AND heure_debut IS NOT NULL AND responsable_id IS NOT NULL
      GROUP BY responsable_id, date, heure_debut HAVING COUNT(*) > 1`);
    // Les responsables ne sont jamais supprimés (seulement désactivés) : la clé étrangère passe en RESTRICT,
    // exigé par MySQL pour une colonne calculée qui dépend de responsable_id.
    const [fks] = await conn.query(`SELECT k.CONSTRAINT_NAME AS name, r.DELETE_RULE AS del FROM information_schema.KEY_COLUMN_USAGE k
      JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = 'bookings' AND k.COLUMN_NAME = 'responsable_id' AND k.REFERENCED_TABLE_NAME = 'responsables'`);
    for (const fk of fks) {
      if (fk.del !== 'RESTRICT' && fk.del !== 'NO ACTION') {
        await conn.query(`ALTER TABLE bookings DROP FOREIGN KEY \`${fk.name}\``);
        await conn.query(`ALTER TABLE bookings ADD CONSTRAINT \`${fk.name}\` FOREIGN KEY (responsable_id) REFERENCES responsables(id) ON DELETE RESTRICT`);
        done.push('clé étrangère responsable -> RESTRICT');
      }
    }
    if (dups.length) {
      console.warn(`Base de données : contrainte d'unicité NON ajoutée, ${dups.length} doublon(s) existant(s) à corriger d'abord.`);
    } else {
      await conn.query(`ALTER TABLE bookings ADD COLUMN slot_key VARCHAR(64) GENERATED ALWAYS AS (
        IF(status IN ('pending','accepted') AND heure_debut IS NOT NULL AND responsable_id IS NOT NULL,
           CONCAT(responsable_id, '|', date, '|', heure_debut), NULL)) STORED,
        ADD UNIQUE INDEX uq_slot (slot_key)`);
      done.push('bookings.slot_key (unicité responsable/date/heure)');
    }
  }
  // 6 bis. Recherche rapide d'une même personne : 8 derniers chiffres du téléphone (colonne calculée indexée)
  //        + emails en minuscules (comparaison exacte et indexée)
  if (!(await columnExists(conn, 'bookings', 'tel8'))) {
    await conn.query("UPDATE bookings SET email = LOWER(email) WHERE email <> LOWER(email)");
    await conn.query("ALTER TABLE bookings ADD COLUMN tel8 VARCHAR(8) GENERATED ALWAYS AS (RIGHT(REGEXP_REPLACE(tel, '[^0-9]', ''), 8)) STORED, ADD INDEX idx_tel8 (tel8)");
    done.push('bookings.tel8 (recherche indexée par téléphone)');
  }
  // 7. Index utiles aux requêtes fréquentes
  const [idx] = await conn.query("SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bookings'");
  const names = new Set(idx.map((i) => i.INDEX_NAME));
  if (!names.has('idx_date_status')) { await conn.query('ALTER TABLE bookings ADD INDEX idx_date_status (date, status)'); done.push('index date+statut'); }
  if (!names.has('idx_email')) { await conn.query('ALTER TABLE bookings ADD INDEX idx_email (email)'); done.push('index email'); }
  if (!names.has('idx_resp_date')) { await conn.query('ALTER TABLE bookings ADD INDEX idx_resp_date (responsable_id, date)'); done.push('index responsable+date'); }

  if (done.length) console.log('Base de données : migration appliquée (' + done.join(', ') + ').');
}

module.exports = { migrate };
