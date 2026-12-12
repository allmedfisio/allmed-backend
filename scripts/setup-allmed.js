#!/usr/bin/env node
/**
 * Setup una tantum di AllMedDB.
 *
 * Operazioni:
 *   1. crea il database AllMedDB se non esiste;
 *   2. crea o aggiorna il login applicativo (default allmed_app);
 *   3. crea l'utente nel database e lo aggiunge a db_owner;
 *   4. applica docs/db/allmed-schema.sql (idempotente).
 *
 * Serve un login SQL con dbcreator + securityadmin (oppure sysadmin).
 * Le password arrivano solo dall'ambiente e non vengono mai stampate.
 *
 * Variabili:
 *   SQL_SERVER           (default 100.86.232.104)
 *   SQL_PORT             (default 50484)
 *   SQL_ADMIN_USER       obbligatoria, login privilegiato
 *   SQL_ADMIN_PASSWORD   obbligatoria
 *   DB_PASSWORD          obbligatoria, password del nuovo allmed_app
 *   ALLMED_DB            (default AllMedDB)
 *   ALLMED_APP_USER      (default allmed_app)
 *   SCHEMA_FILE          (default ../../docs/db/allmed-schema.sql)
 *
 * Uso manuale:
 *   $env:SQL_ADMIN_USER = '...'
 *   $env:SQL_ADMIN_PASSWORD = '...'
 *   $env:DB_PASSWORD = '...'
 *   node scripts/setup-allmed.js
 */

const fs = require("fs");
const path = require("path");
const sql = require("mssql");

const SERVER = process.env.SQL_SERVER || "100.86.232.104";
const PORT = Number(process.env.SQL_PORT || 50484);
const DB_NAME = process.env.ALLMED_DB || "AllMedDB";
const APP_USER = process.env.ALLMED_APP_USER || "allmed_app";
const SCHEMA_FILE = process.env.SCHEMA_FILE
  ? path.resolve(process.env.SCHEMA_FILE)
  : path.resolve(__dirname, "..", "..", "docs", "db", "allmed-schema.sql");

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Variabile ${name} mancante.`);
  }
  return value;
}

function connectionConfig(database, user, password) {
  return {
    server: SERVER,
    port: PORT,
    database,
    user,
    password,
    options: {
      encrypt: false,
      trustServerCertificate: true,
      enableArithAbort: true,
      useUTC: true,
    },
    connectionTimeout: 20_000,
    requestTimeout: 120_000,
  };
}

async function connect(database, user, password) {
  const pool = new sql.ConnectionPool(
    connectionConfig(database, user, password),
  );
  await pool.connect();
  return pool;
}

async function main() {
  const adminUser = required("SQL_ADMIN_USER");
  const adminPassword = required("SQL_ADMIN_PASSWORD");
  const appPassword =
    process.env.DB_PASSWORD || process.env.ALLMED_APP_PASSWORD;

  if (!appPassword) {
    throw new Error("Imposta DB_PASSWORD (password per allmed_app).");
  }
  if (!fs.existsSync(SCHEMA_FILE)) {
    throw new Error(`Schema non trovato: ${SCHEMA_FILE}`);
  }

  console.log(
    `[SETUP] Server ${SERVER}:${PORT}, database ${DB_NAME}, login ${APP_USER}`,
  );
  console.log("[SETUP] Connessione con il login privilegiato...");

  let master;
  try {
    master = await connect("master", adminUser, adminPassword);

    await master.request().input("db", sql.NVarChar(128), DB_NAME).query(`
        IF DB_ID(@db) IS NULL
        BEGIN
          DECLARE @sql NVARCHAR(MAX) =
            N'CREATE DATABASE ' + QUOTENAME(@db) + N';';
          EXEC sp_executesql @sql;
        END
      `);

    await master
      .request()
      .input("login", sql.NVarChar(128), APP_USER)
      .input("pwd", sql.NVarChar(128), appPassword).query(`
        DECLARE @sql NVARCHAR(MAX);
        -- CREATE/ALTER LOGIN vogliono la password come literal, non come
        -- parametro: la si incorpora con QUOTENAME(..., '''') che la racchiude
        -- tra apici e raddoppia quelli interni.
        IF NOT EXISTS (SELECT 1 FROM sys.sql_logins WHERE name = @login)
          SET @sql =
            N'CREATE LOGIN ' + QUOTENAME(@login) +
            N' WITH PASSWORD = ' + QUOTENAME(@pwd, '''') +
            N', CHECK_POLICY = ON;';
        ELSE
          SET @sql =
            N'ALTER LOGIN ' + QUOTENAME(@login) +
            N' WITH PASSWORD = ' + QUOTENAME(@pwd, '''') + N';';
        EXEC sp_executesql @sql;
      `);
  } finally {
    if (master) {
      await master.close().catch(() => {});
    }
  }

  console.log("[SETUP] Database e login pronti. Applico lo schema...");

  let dbPool;
  try {
    dbPool = await connect(DB_NAME, adminUser, adminPassword);

    await dbPool.request().input("login", sql.NVarChar(128), APP_USER).query(`
        IF NOT EXISTS (
          SELECT 1 FROM sys.database_principals WHERE name = @login
        )
        BEGIN
          DECLARE @sql NVARCHAR(MAX) =
            N'CREATE USER ' + QUOTENAME(@login) +
            N' FOR LOGIN ' + QUOTENAME(@login) + N';';
          EXEC sp_executesql @sql;
        END

        IF NOT EXISTS (
          SELECT 1
            FROM sys.database_role_members drm
            JOIN sys.database_principals r
              ON r.principal_id = drm.role_principal_id
            JOIN sys.database_principals m
              ON m.principal_id = drm.member_principal_id
           WHERE r.name = 'db_owner'
             AND m.name = @login
        )
        BEGIN
          DECLARE @roleSql NVARCHAR(MAX) =
            N'ALTER ROLE db_owner ADD MEMBER ' +
            QUOTENAME(@login) + N';';
          EXEC sp_executesql @roleSql;
        END
      `);

    const schemaText = fs.readFileSync(SCHEMA_FILE, "utf8");
    const batches = schemaText
      .split(/^\s*GO\s*$/gim)
      .map((batch) => batch.trim())
      .filter(Boolean);

    for (let index = 0; index < batches.length; index += 1) {
      try {
        await dbPool.request().batch(batches[index]);
      } catch (err) {
        throw new Error(
          `Errore schema (batch ${index + 1}/${batches.length}): ${
            err?.message || err
          }`,
        );
      }
    }

    const counts = await dbPool.request().query(`
      SELECT
        (SELECT COUNT(*) FROM sys.tables
          WHERE schema_id = SCHEMA_ID('dbo')) AS tables,
        (SELECT COUNT(*) FROM sys.sequences
          WHERE schema_id = SCHEMA_ID('dbo')) AS sequences
    `);

    console.log(
      `[SETUP] Schema applicato: ${counts.recordset[0].tables} tabelle, ` +
        `${counts.recordset[0].sequences} sequenza/e.`,
    );
  } finally {
    if (dbPool) {
      await dbPool.close().catch(() => {});
    }
  }

  console.log("[SETUP] Completato.");
}

main().catch((err) => {
  console.error("[SETUP] Errore:", err?.message || err);
  process.exitCode = 1;
});
