#!/usr/bin/env node
/**
 * Migrazione Fase 1 — agenda unica + invio WhatsApp automatico.
 *
 * Modifiche idempotenti su AllMedDB:
 *   patients:
 *     - source            ('medistudio' | 'manual'), default 'medistudio'
 *     - completed_at      (quando passa a completato)
 *     - whatsapp_sent_at  (esito invio recensione: verde in segreteria)
 *     - whatsapp_attempts (tentativi invio automatico)
 *   doctors:
 *     - manual            (aggiunto a mano oggi)
 *     - manual_on         (data aggiunta manuale)
 *     - removed_on        (override di rimozione, solo per quel giorno)
 *     - study_override_on (studio cambiato a mano, solo per quel giorno)
 *
 * Backfill: i pazienti senza medistudio_appointment_id diventano 'manual'.
 *
 * Uso:
 *   node scripts/migrate-fase1.js            # dry-run
 *   node scripts/migrate-fase1.js --apply    # applica
 *
 * Le credenziali arrivano da DB_* nel .env (allmed_app, db_owner).
 */

require("dotenv/config");
const sql = require("mssql");

const APPLY = process.argv.includes("--apply");

function connectionConfig() {
  return {
    server: process.env.DB_SERVER || "localhost",
    port: Number(process.env.DB_PORT || 1433),
    database: process.env.DB_NAME || "AllMedDB",
    user: process.env.DB_USER || "allmed_app",
    password: process.env.DB_PASSWORD || "",
    options: {
      encrypt: process.env.DB_ENCRYPT !== "false",
      trustServerCertificate: process.env.DB_TRUST_CERT !== "false",
      enableArithAbort: true,
      useUTC: true,
    },
    connectionTimeout: 15_000,
    requestTimeout: 60_000,
  };
}

async function hasColumn(pool, table, column) {
  const result = await pool
    .request()
    .input("table", sql.NVarChar(256), table)
    .input("column", sql.NVarChar(128), column)
    .query(
      `SELECT 1 AS ok
         FROM sys.columns
        WHERE object_id = OBJECT_ID(@table) AND name = @column`,
    );
  return result.recordset.length > 0;
}

async function hasConstraint(pool, table, name) {
  const result = await pool
    .request()
    .input("table", sql.NVarChar(256), table)
    .input("name", sql.NVarChar(128), name)
    .query(
      `SELECT 1 AS ok
         FROM sys.objects
        WHERE parent_object_id = OBJECT_ID(@table) AND name = @name`,
    );
  return result.recordset.length > 0;
}

async function main() {
  if (!process.env.DB_PASSWORD) {
    throw new Error("DB_PASSWORD mancante nel .env");
  }

  const pool = await new sql.ConnectionPool(connectionConfig()).connect();
  const planned = [];

  try {
    // patients.source
    if (!(await hasColumn(pool, "dbo.patients", "source"))) {
      planned.push("patients.source: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients ADD source NVARCHAR(20) NOT NULL
            CONSTRAINT DF_patients_source DEFAULT 'medistudio' WITH VALUES;
        `);
      }
    }
    if (
      !(await hasConstraint(pool, "dbo.patients", "CK_patients_source"))
    ) {
      planned.push("CK_patients_source: nuovo vincolo");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients ADD CONSTRAINT CK_patients_source
            CHECK (source IN ('medistudio', 'manual'));
        `);
      }
    }

    // patients.completed_at
    if (!(await hasColumn(pool, "dbo.patients", "completed_at"))) {
      planned.push("patients.completed_at: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients ADD completed_at DATETIME2(3) NULL;
        `);
      }
    }

    // patients.whatsapp_sent_at
    if (!(await hasColumn(pool, "dbo.patients", "whatsapp_sent_at"))) {
      planned.push("patients.whatsapp_sent_at: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients ADD whatsapp_sent_at DATETIME2(3) NULL;
        `);
      }
    }

    // patients.whatsapp_attempts
    if (!(await hasColumn(pool, "dbo.patients", "whatsapp_attempts"))) {
      planned.push("patients.whatsapp_attempts: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients ADD whatsapp_attempts INT NOT NULL
            CONSTRAINT DF_patients_whatsapp_attempts DEFAULT 0 WITH VALUES;
        `);
      }
    }

    // doctors.manual
    if (!(await hasColumn(pool, "dbo.doctors", "manual"))) {
      planned.push("doctors.manual: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.doctors ADD manual BIT NOT NULL
            CONSTRAINT DF_doctors_manual DEFAULT 0 WITH VALUES;
        `);
      }
    }

    // doctors.manual_on
    if (!(await hasColumn(pool, "dbo.doctors", "manual_on"))) {
      planned.push("doctors.manual_on: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.doctors ADD manual_on DATE NULL;
        `);
      }
    }

    // doctors.removed_on
    if (!(await hasColumn(pool, "dbo.doctors", "removed_on"))) {
      planned.push("doctors.removed_on: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.doctors ADD removed_on DATE NULL;
        `);
      }
    }

    // doctors.study_override_on
    if (!(await hasColumn(pool, "dbo.doctors", "study_override_on"))) {
      planned.push("doctors.study_override_on: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.doctors ADD study_override_on DATE NULL;
        `);
      }
    }

    // Backfill source per i pazienti manuali esistenti (idempotente).
    if (APPLY) {
      const backfill = await pool.request().query(
        `UPDATE dbo.patients
            SET source = 'manual'
          WHERE medistudio_appointment_id IS NULL
            AND source <> 'manual'`,
      );
      if (backfill.rowsAffected && backfill.rowsAffected[0] > 0) {
        console.log(
          `[MIGRAZIONE] Pazienti marcati manual: ${backfill.rowsAffected[0]}`,
        );
      }
    }

    if (planned.length === 0) {
      console.log(
        "[MIGRAZIONE] Nessuna modifica necessaria: schema già aggiornato.",
      );
    } else {
      console.log(
        `[MIGRAZIONE] ${APPLY ? "Applicate" : "Da applicare"} ${planned.length} modifiche:`,
      );
      for (const item of planned) {
        console.log(`  - ${item}`);
      }
      if (!APPLY) {
        console.log("[MIGRAZIONE] Dry-run: rilancia con --apply per scrivere.");
      }
    }
  } finally {
    await pool.close();
  }
}

main().catch((err) => {
  console.error("[MIGRAZIONE] Errore:", err?.message || err);
  process.exit(1);
});
