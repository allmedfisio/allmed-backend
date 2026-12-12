import "dotenv/config";
import * as sql from "mssql";

/**
 * Accesso a AllMedDB (SQL Server on-prem).
 *
 * - Pool unico condiviso da tutte le richieste.
 * - Parametri sempre bindati: nessuna interpolazione di valori nelle query.
 * - `withTransaction` per le operazioni che devono essere atomiche
 *   (chiamata paziente, rimozione medico).
 *
 * Le credenziali arrivano solo da variabili d'ambiente: nessuna password
 * nel repository. Vedi `.env.example`.
 */

type Params = Record<string, unknown>;

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function buildConfig(): sql.config {
  const user = (process.env.DB_USER || "").trim();
  const password = process.env.DB_PASSWORD || "";

  if (!user || !password) {
    throw new Error(
      "[DB] Configurazione mancante: imposta DB_USER e DB_PASSWORD " +
        "(utente SQL allmed_app). Vedi .env.example.",
    );
  }

  return {
    server: process.env.DB_SERVER || "localhost",
    port: positiveNumber(process.env.DB_PORT, 1433),
    database: process.env.DB_NAME || "AllMedDB",
    user,
    password,
    options: {
      // In rete locale il certificato è spesso self-signed: di default
      // crittografia attiva ma certificato non verificato. In produzione
      // si può impostare DB_TRUST_CERT=false con un certificato valido.
      encrypt: process.env.DB_ENCRYPT !== "false",
      trustServerCertificate: process.env.DB_TRUST_CERT !== "false",
      enableArithAbort: true,
      // Gli orari operativi sono ora locale "wall clock": il driver deve
      // restituire componenti UTC uguali all'ora salvata (vedi lib/dates.ts).
      useUTC: true,
    },
    pool: {
      min: 0,
      max: positiveNumber(process.env.DB_POOL_MAX, 10),
      idleTimeoutMillis: 30_000,
    },
    connectionTimeout: positiveNumber(
      process.env.DB_CONNECT_TIMEOUT_MS,
      15_000,
    ),
    requestTimeout: positiveNumber(process.env.DB_REQUEST_TIMEOUT_MS, 15_000),
  };
}

let poolPromise: Promise<sql.ConnectionPool> | null = null;

/** Restituisce il pool, creandolo alla prima richiesta. */
export function getPool(): Promise<sql.ConnectionPool> {
  if (!poolPromise) {
    const dbConfig = buildConfig();

    poolPromise = new sql.ConnectionPool(dbConfig)
      .connect()
      .then((pool) => {
        console.log(
          `[DB] Connesso a ${dbConfig.database}@${dbConfig.server}:${dbConfig.port}`,
        );
        pool.on("error", (err) => {
          console.error("[DB] Errore del pool:", err.message);
        });
        return pool;
      })
      .catch((err) => {
        // Consente un nuovo tentativo alla richiesta successiva.
        poolPromise = null;
        console.error("[DB] Connessione fallita:", err?.message || err);
        throw err;
      });
  }

  return poolPromise;
}

function bindParams(request: sql.Request, params: Params): void {
  for (const [name, value] of Object.entries(params)) {
    request.input(name, value as any);
  }
}

/** Esegue una query e restituisce le righe (array vuoto se nessuna). */
export async function query<T = any>(
  text: string,
  params: Params = {},
): Promise<T[]> {
  const request = (await getPool()).request();
  bindParams(request, params);
  const result = await request.query<T>(text);
  return result.recordset ?? [];
}

/** Esegue una query e restituisce la prima riga, oppure null. */
export async function queryOne<T = any>(
  text: string,
  params: Params = {},
): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows.length > 0 ? rows[0] : null;
}

/** Esegue una query dentro una transazione già aperta. */
export async function txQuery<T = any>(
  transaction: sql.Transaction,
  text: string,
  params: Params = {},
): Promise<T[]> {
  const request = new sql.Request(transaction);
  bindParams(request, params);
  const result = await request.query<T>(text);
  return result.recordset ?? [];
}

/** Apre una transazione, esegue `work` e fa commit/rollback. */
export async function withTransaction<T>(
  work: (transaction: sql.Transaction) => Promise<T>,
): Promise<T> {
  const pool = await getPool();
  const transaction = new sql.Transaction(pool);
  await transaction.begin();

  try {
    const result = await work(transaction);
    await transaction.commit();
    return result;
  } catch (err) {
    try {
      await transaction.rollback();
    } catch {
      // Il rollback può fallire se la connessione è già caduta: prevale
      // l'errore originale, che è più utile nei log.
    }
    throw err;
  }
}

/** Chiude il pool (shutdown controllato). */
export async function closePool(): Promise<void> {
  if (!poolPromise) return;
  const current = poolPromise;
  poolPromise = null;
  try {
    const pool = await current;
    await pool.close();
    console.log("[DB] Pool chiuso");
  } catch (err: any) {
    console.error("[DB] Errore chiusura pool:", err?.message || err);
  }
}
