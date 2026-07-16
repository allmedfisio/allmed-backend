import * as dotenv from "dotenv";
import admin from "firebase-admin";
import { readFileSync, existsSync } from "fs";
import path from "path";

// Carica subito le variabili d'ambiente
dotenv.config();

// Ordine di caricamento credenziali:
//  1) Secret File su Render  → /etc/secrets/firebase-key.json
//  2) File locale (dev)      → firebase-key.json
//  3) Variabile d'ambiente   → SERVICE_ACCOUNT_JSON

const secretPath = "/etc/secrets/firebase-key.json";
const localPath = path.resolve(__dirname, "..", "firebase-key.json");

/**
 * Carica le credenziali service account dal file system o env var.
 * Solleva eccezione se nessuna fonte è disponibile.
 */
function loadServiceAccount(): any {
  for (const filePath of [secretPath, localPath]) {
    if (existsSync(filePath)) {
      console.log("📄 Carico credenziali da:", filePath);
      return JSON.parse(readFileSync(filePath, "utf8"));
    }
  }

  if (process.env.SERVICE_ACCOUNT_JSON) {
    console.log("🌍 Carico credenziali da SERVICE_ACCOUNT_JSON");
    return JSON.parse(process.env.SERVICE_ACCOUNT_JSON);
  }

  console.error(
    "❌ Nessuna credenziale Firebase trovata!\n" +
    "   Su Render: crea un Secret File chiamato firebase-key.json\n" +
    "   In locale: metti firebase-key.json nella root del progetto"
  );
  process.exit(1);
}

/** Inizializza Firebase Admin con le credenziali date */
function initFirebaseApp(serviceAccount: any): void {
  console.log("🚀 Inizializzo Firebase Admin SDK...");
  console.log("   project_id:", serviceAccount.project_id);
  console.log("   client_email:", serviceAccount.client_email);
  console.log("   private_key_id:", serviceAccount.private_key_id);
  console.log("   private_key presente:", !!serviceAccount.private_key);

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
  });

  console.log("✅ Firebase inizializzato con successo!");
}

// --- Avvio iniziale ---

const serviceAccount = loadServiceAccount();

if (!admin.apps.length) {
  initFirebaseApp(serviceAccount);
} else {
  console.warn(
    "⚠️  Firebase già inizializzato (probabilmente da FIREBASE_CONFIG).",
    "   Se il login fallisce, rimuovi la variabile FIREBASE_CONFIG da Render!"
  );
}

// Usiamo `let` invece di `const` così gli import negli altri moduli
// (CommonJS via TypeScript) ottengono un live binding e vedono
// il nuovo riferimento dopo un recovery.
export let db = admin.firestore();
export let bucket = admin.storage().bucket();
console.log("🔗 Firestore pronto");

// --- Auto-recovery per token OAuth2 scaduto ---

let recoveryInProgress = false;

/**
 * Rileva se l'errore è un PERMISSION_DENIED di Firestore (codice gRPC 7).
 * Questo succede quando l'access token OAuth2 è scaduto e il refresh
 * automatico è fallito — l'SDK entra in uno stato "avvelenato".
 */
export function isPermissionDenied(err: any): boolean {
  return (
    err?.code === 7 ||
    err?.message?.includes("PERMISSION_DENIED") ||
    err?.details?.includes("PERMISSION_DENIED")
  );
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
export async function recoverFirestoreAuth(): Promise<boolean> {
  // Evita recovery paralleli
  if (recoveryInProgress) {
    console.log("⏳ Recovery già in corso, attendo...");
    await new Promise((r) => setTimeout(r, 3000));
    return true;
  }

  recoveryInProgress = true;
  console.warn("🔄 [RECOVERY] Avvio recovery autenticazione Firestore...");

  try {
    // 1. Cancella tutte le app Firebase
    const apps = [...admin.apps];
    console.log(`   Cancello ${apps.length} app Firebase...`);
    await Promise.all(apps.map((app) => app!.delete()));

    // 2. Ricarica le credenziali (leggendole di nuovo da disco/env)
    const freshServiceAccount = loadServiceAccount();

    // 3. Reinizializza
    initFirebaseApp(freshServiceAccount);

    // 4. Aggiorna i riferimenti esportati (live binding per i moduli consumer)
    db = admin.firestore();
    bucket = admin.storage().bucket();

    console.log("✅ [RECOVERY] Recovery completato! Firestore re-inizializzato.");
    return true;
  } catch (err: any) {
    console.error("❌ [RECOVERY] Fallito:", err.message);
    return false;
  } finally {
    recoveryInProgress = false;
  }
}
