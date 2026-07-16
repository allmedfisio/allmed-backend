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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.bucket = exports.db = void 0;
exports.isPermissionDenied = isPermissionDenied;
exports.recoverFirestoreAuth = recoverFirestoreAuth;
const dotenv = __importStar(require("dotenv"));
const firebase_admin_1 = __importDefault(require("firebase-admin"));
const fs_1 = require("fs");
const path_1 = __importDefault(require("path"));
// Carica subito le variabili d'ambiente
dotenv.config();
// Ordine di caricamento credenziali:
//  1) Secret File su Render  → /etc/secrets/firebase-key.json
//  2) File locale (dev)      → firebase-key.json
//  3) Variabile d'ambiente   → SERVICE_ACCOUNT_JSON
const secretPath = "/etc/secrets/firebase-key.json";
const localPath = path_1.default.resolve(__dirname, "..", "firebase-key.json");
/**
 * Carica le credenziali service account dal file system o env var.
 * Solleva eccezione se nessuna fonte è disponibile.
 */
function loadServiceAccount() {
    for (const filePath of [secretPath, localPath]) {
        if ((0, fs_1.existsSync)(filePath)) {
            console.log("📄 Carico credenziali da:", filePath);
            return JSON.parse((0, fs_1.readFileSync)(filePath, "utf8"));
        }
    }
    if (process.env.SERVICE_ACCOUNT_JSON) {
        console.log("🌍 Carico credenziali da SERVICE_ACCOUNT_JSON");
        return JSON.parse(process.env.SERVICE_ACCOUNT_JSON);
    }
    console.error("❌ Nessuna credenziale Firebase trovata!\n" +
        "   Su Render: crea un Secret File chiamato firebase-key.json\n" +
        "   In locale: metti firebase-key.json nella root del progetto");
    process.exit(1);
}
/** Inizializza Firebase Admin con le credenziali date */
function initFirebaseApp(serviceAccount) {
    console.log("🚀 Inizializzo Firebase Admin SDK...");
    console.log("   project_id:", serviceAccount.project_id);
    console.log("   client_email:", serviceAccount.client_email);
    console.log("   private_key_id:", serviceAccount.private_key_id);
    console.log("   private_key presente:", !!serviceAccount.private_key);
    firebase_admin_1.default.initializeApp({
        credential: firebase_admin_1.default.credential.cert(serviceAccount),
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
    });
    console.log("✅ Firebase inizializzato con successo!");
}
// --- Avvio iniziale ---
const serviceAccount = loadServiceAccount();
if (!firebase_admin_1.default.apps.length) {
    initFirebaseApp(serviceAccount);
}
else {
    console.warn("⚠️  Firebase già inizializzato (probabilmente da FIREBASE_CONFIG).", "   Se il login fallisce, rimuovi la variabile FIREBASE_CONFIG da Render!");
}
// Usiamo `let` invece di `const` così gli import negli altri moduli
// (CommonJS via TypeScript) ottengono un live binding e vedono
// il nuovo riferimento dopo un recovery.
exports.db = firebase_admin_1.default.firestore();
exports.bucket = firebase_admin_1.default.storage().bucket();
console.log("🔗 Firestore pronto");
// --- Auto-recovery per token OAuth2 scaduto ---
let recoveryInProgress = false;
/**
 * Rileva se l'errore è un PERMISSION_DENIED di Firestore (codice gRPC 7).
 * Questo succede quando l'access token OAuth2 è scaduto e il refresh
 * automatico è fallito — l'SDK entra in uno stato "avvelenato".
 */
function isPermissionDenied(err) {
    var _a, _b;
    return ((err === null || err === void 0 ? void 0 : err.code) === 7 ||
        ((_a = err === null || err === void 0 ? void 0 : err.message) === null || _a === void 0 ? void 0 : _a.includes("PERMISSION_DENIED")) ||
        ((_b = err === null || err === void 0 ? void 0 : err.details) === null || _b === void 0 ? void 0 : _b.includes("PERMISSION_DENIED")));
}
/**
 * Forza la re-inizializzazione completa di Firebase Admin SDK.
 * Da chiamare quando si rileva un PERMISSION_DENIED che indica
 * token OAuth2 scaduto/invalido.
 *
 * - Cancella tutte le app Firebase esistenti
 * - Ricarica le credenziali da file/env
 * - Reinizializza l'app
 * - Aggiorna i riferimenti `db` e `bucket`
 *
 * @returns true se il recovery è riuscito, false altrimenti
 */
function recoverFirestoreAuth() {
    return __awaiter(this, void 0, void 0, function* () {
        // Evita recovery paralleli
        if (recoveryInProgress) {
            console.log("⏳ Recovery già in corso, attendo...");
            yield new Promise((r) => setTimeout(r, 3000));
            return true;
        }
        recoveryInProgress = true;
        console.warn("🔄 [RECOVERY] Avvio recovery autenticazione Firestore...");
        try {
            // 1. Cancella tutte le app Firebase
            const apps = [...firebase_admin_1.default.apps];
            console.log(`   Cancello ${apps.length} app Firebase...`);
            yield Promise.all(apps.map((app) => app.delete()));
            // 2. Ricarica le credenziali (leggendole di nuovo da disco/env)
            const freshServiceAccount = loadServiceAccount();
            // 3. Reinizializza
            initFirebaseApp(freshServiceAccount);
            // 4. Aggiorna i riferimenti esportati (live binding per i moduli consumer)
            exports.db = firebase_admin_1.default.firestore();
            exports.bucket = firebase_admin_1.default.storage().bucket();
            console.log("✅ [RECOVERY] Recovery completato! Firestore re-inizializzato.");
            return true;
        }
        catch (err) {
            console.error("❌ [RECOVERY] Fallito:", err.message);
            return false;
        }
        finally {
            recoveryInProgress = false;
        }
    });
}
