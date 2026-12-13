#!/usr/bin/env node
/**
 * Migrazione Fase 0 - affidabilità del sync Medistudio.
 *
 * Modifiche idempotenti su AllMedDB:
 *   1. patients.status accetta anche 'annullato';
 *   2. patients.medistudio_event ('annullato' | 'spostato') per segnalare
 *      cancellazioni/spostamenti di pazienti già in coda;
 *   3. sync_log.patients_cancelled e sync_log.patients_moved.
 *
 * Uso:
 *   node scripts/migrate-fase0.js            # dry-run
 *   node scripts/migrate-fase0.js --apply    # applica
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

async function patientsStatusDefinition(pool) {
  const result = await pool.request().query(
    `SELECT definition
       FROM sys.check_constraints
      WHERE parent_object_id = OBJECT_ID('dbo.patients')
        AND name = 'CK_patients_status'`,
  );
  return result.recordset[0]?.definition || "";
}

async function main() {
  if (!process.env.DB_PASSWORD) {
    throw new Error("DB_PASSWORD mancante nel .env");
  }

  const pool = await new sql.ConnectionPool(connectionConfig()).connect();
  const planned = [];

  try {
    const definition = await patientsStatusDefinition(pool);
    if (!definition) {
      throw new Error(
        "Vincolo CK_patients_status non trovato: schema inatteso, migrazione annullata.",
      );
    }
    if (!definition.includes("annullato")) {
      planned.push("CK_patients_status: aggiunge lo stato 'annullato'");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients DROP CONSTRAINT CK_patients_status;
          ALTER TABLE dbo.patients ADD CONSTRAINT CK_patients_status
            CHECK (status IN ('prenotato', 'in_attesa', 'in_visita', 'completato', 'in_archivio', 'annullato'));
        `);
      }
    }

    if (!(await hasColumn(pool, "dbo.patients", "medistudio_event"))) {
      planned.push("patients.medistudio_event: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients ADD medistudio_event NVARCHAR(20) NULL;
        `);
      }
    }

    if (
      !(await hasConstraint(
        pool,
        "dbo.patients",
        "CK_patients_medistudio_event",
      ))
    ) {
      planned.push("CK_patients_medistudio_event: nuovo vincolo");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.patients ADD CONSTRAINT CK_patients_medistudio_event
            CHECK (medistudio_event IS NULL OR medistudio_event IN ('annullato', 'spostato'));
        `);
      }
    }

    if (!(await hasColumn(pool, "dbo.sync_log", "patients_cancelled"))) {
      planned.push("sync_log.patients_cancelled: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.sync_log ADD patients_cancelled INT NOT NULL
            CONSTRAINT DF_sync_log_cancelled DEFAULT 0 WITH VALUES;
        `);
      }
    }

    if (!(await hasColumn(pool, "dbo.sync_log", "patients_moved"))) {
      planned.push("sync_log.patients_moved: nuova colonna");
      if (APPLY) {
        await pool.request().batch(`
          ALTER TABLE dbo.sync_log ADD patients_moved INT NOT NULL
            CONSTRAINT DF_sync_log_moved DEFAULT 0 WITH VALUES;
        `);
      }
    }

    if (planned.length === 0) {
      console.log("[MIGRAZIONE] Nessuna modifica necessaria: schema già aggiornato.");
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
