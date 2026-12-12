"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getPool = getPool;
exports.query = query;
exports.queryOne = queryOne;
exports.txQuery = txQuery;
exports.withTransaction = withTransaction;
exports.closePool = closePool;
require("dotenv/config");
const sql = __importStar(require("mssql"));
function positiveNumber(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function buildConfig() {
    const user = (process.env.DB_USER || "").trim();
    const password = process.env.DB_PASSWORD || "";
    if (!user || !password) {
        throw new Error("[DB] Configurazione mancante: imposta DB_USER e DB_PASSWORD " +
            "(utente SQL allmed_app). Vedi .env.example.");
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
            idleTimeoutMillis: 30000,
        },
        connectionTimeout: positiveNumber(process.env.DB_CONNECT_TIMEOUT_MS, 15000),
        requestTimeout: positiveNumber(process.env.DB_REQUEST_TIMEOUT_MS, 15000),
    };
}
let poolPromise = null;
/** Restituisce il pool, creandolo alla prima richiesta. */
function getPool() {
    if (!poolPromise) {
        const dbConfig = buildConfig();
        poolPromise = new sql.ConnectionPool(dbConfig)
            .connect()
            .then((pool) => {
            console.log(`[DB] Connesso a ${dbConfig.database}@${dbConfig.server}:${dbConfig.port}`);
            pool.on("error", (err) => {
                console.error("[DB] Errore del pool:", err.message);
            });
            return pool;
        })
            .catch((err) => {
            // Consente un nuovo tentativo alla richiesta successiva.
            poolPromise = null;
            console.error("[DB] Connessione fallita:", (err === null || err === void 0 ? void 0 : err.message) || err);
            throw err;
        });
    }
    return poolPromise;
}
function bindParams(request, params) {
    for (const [name, value] of Object.entries(params)) {
        request.input(name, value);
    }
}
/** Esegue una query e restituisce le righe (array vuoto se nessuna). */
function query(text_1) {
    return __awaiter(this, arguments, void 0, function* (text, params = {}) {
        var _a;
        const request = (yield getPool()).request();
        bindParams(request, params);
        const result = yield request.query(text);
        return (_a = result.recordset) !== null && _a !== void 0 ? _a : [];
    });
}
/** Esegue una query e restituisce la prima riga, oppure null. */
function queryOne(text_1) {
    return __awaiter(this, arguments, void 0, function* (text, params = {}) {
        const rows = yield query(text, params);
        return rows.length > 0 ? rows[0] : null;
    });
}
/** Esegue una query dentro una transazione già aperta. */
function txQuery(transaction_1, text_1) {
    return __awaiter(this, arguments, void 0, function* (transaction, text, params = {}) {
        var _a;
        const request = new sql.Request(transaction);
        bindParams(request, params);
        const result = yield request.query(text);
        return (_a = result.recordset) !== null && _a !== void 0 ? _a : [];
    });
}
/** Apre una transazione, esegue `work` e fa commit/rollback. */
function withTransaction(work) {
    return __awaiter(this, void 0, void 0, function* () {
        const pool = yield getPool();
        const transaction = new sql.Transaction(pool);
        yield transaction.begin();
        try {
            const result = yield work(transaction);
            yield transaction.commit();
            return result;
        }
        catch (err) {
            try {
                yield transaction.rollback();
            }
            catch (_a) {
                // Il rollback può fallire se la connessione è già caduta: prevale
                // l'errore originale, che è più utile nei log.
            }
            throw err;
        }
    });
}
/** Chiude il pool (shutdown controllato). */
function closePool() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!poolPromise)
            return;
        const current = poolPromise;
        poolPromise = null;
        try {
            const pool = yield current;
            yield pool.close();
            console.log("[DB] Pool chiuso");
        }
        catch (err) {
            console.error("[DB] Errore chiusura pool:", (err === null || err === void 0 ? void 0 : err.message) || err);
        }
    });
}
