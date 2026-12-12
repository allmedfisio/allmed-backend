#!/usr/bin/env node
/**
 * Crea o aggiorna un utente in dbo.admins.
 *
 * La password NON è mai salvata in chiaro né nel repository: arriva da
 * variabile d'ambiente e viene salvata solo come hash bcrypt.
 *
 * Uso (dalla cartella allmed-manager-backend, dopo `npm run build`):
 *
 *   $env:ADMIN_USERNAME = 'admin'
 *   $env:ADMIN_PASSWORD = 'una-password-lunga-e-casuale'
 *   $env:ADMIN_ROLE     = 'admin'     # admin | segreteria | medico | sala-attesa
 *   node scripts/seed-admin.js
 *
 * Se l'utente esiste già, aggiorna password e ruolo.
 */

const bcrypt = require("bcryptjs");
const { query, closePool } = require("../dist/db.js");

const ROLES = new Set(["admin", "segreteria", "medico", "sala-attesa"]);
const MIN_PASSWORD_LENGTH = 12;

function fail(message) {
  console.error(`[SEED] ${message}`);
  process.exitCode = 1;
  throw new Error(message);
}

async function main() {
  const username = (process.env.ADMIN_USERNAME || "").trim();
  const password = process.env.ADMIN_PASSWORD || "";
  const role = (process.env.ADMIN_ROLE || "admin").trim();

  if (!username) {
    fail("ADMIN_USERNAME mancante.");
  }
  if (username.length > 100) {
    fail("ADMIN_USERNAME troppo lungo (max 100 caratteri).");
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    fail(
      `ADMIN_PASSWORD troppo corta: minimo ${MIN_PASSWORD_LENGTH} caratteri.`,
    );
  }
  if (!ROLES.has(role)) {
    fail(
      `ADMIN_ROLE non valido: "${role}". Valori ammessi: ${[...ROLES].join(
        ", ",
      )}.`,
    );
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const existing = await query(
    `SELECT id FROM dbo.admins WHERE username = @username`,
    { username },
  );

  if (existing.length > 0) {
    await query(
      `UPDATE dbo.admins
          SET password_hash = @password_hash,
              role = @role,
              updated_at = SYSUTCDATETIME()
        WHERE username = @username`,
      { username, password_hash: passwordHash, role },
    );
    console.log(`[SEED] Utente "${username}" aggiornato (ruolo: ${role}).`);
  } else {
    await query(
      `INSERT INTO dbo.admins (username, password_hash, role)
       VALUES (@username, @password_hash, @role)`,
      { username, password_hash: passwordHash, role },
    );
    console.log(`[SEED] Utente "${username}" creato (ruolo: ${role}).`);
  }
}

main()
  .catch((err) => {
    if (!process.exitCode) {
      console.error("[SEED] Errore:", err?.message || err);
      process.exitCode = 1;
    }
  })
  .finally(async () => {
    await closePool();
    process.exit(process.exitCode || 0);
  });
