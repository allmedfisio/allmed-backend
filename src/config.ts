import dotenv from "dotenv";

// Deve essere il primo import applicativo: le altre parti del backend
// leggono process.env al momento del caricamento del modulo.
dotenv.config();

function fatal(message: string): never {
  console.error(`\n[CONFIG] ${message}\n`);
  process.exit(1);
}

function readJwtSecret(): string {
  const secret = (process.env.JWT_SECRET_KEY || "").trim();

  if (!secret) {
    fatal(
      "JWT_SECRET_KEY non impostata. " +
        "Configura una secret casuale di almeno 32 caratteri " +
        "(Render → Environment, oppure file .env in locale).",
    );
  }

  if (secret.length < 32) {
    fatal(
      "JWT_SECRET_KEY troppo corta: servono almeno 32 caratteri. " +
        "Genera un valore con: openssl rand -hex 64",
    );
  }

  return secret;
}

const DEFAULT_CORS_ORIGINS = [
  "https://allmed-manager-frontend.web.app",
  "https://allmed-manager-frontend.firebaseapp.com",
  // Sviluppo locale (Ionic / Angular / Capacitor)
  "http://localhost:8100",
  "http://localhost:4200",
  "http://localhost",
  "https://localhost",
  "capacitor://localhost",
  "ionic://localhost",
];

function readCorsOrigins(): string[] {
  const raw = (process.env.CORS_ORIGINS || "").trim();
  const values = raw ? raw.split(",") : DEFAULT_CORS_ORIGINS;
  return values.map((value) => value.trim()).filter(Boolean);
}

export const config = {
  port: Number(process.env.PORT) || 5000,
  jwtSecret: readJwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "12h",
  corsOrigins: readCorsOrigins(),
  // Render (e quasi tutti i Paesi dietro proxy) richiede trust proxy
  // per rate limiting e IP reali. Disattivabile con TRUST_PROXY=false.
  trustProxy: process.env.TRUST_PROXY !== "false",
  // Usato solo dai test locali: evita di aprire listener Firestore.
  realtimeDisabled: process.env.REALTIME_DISABLED === "1",
};

export function isOriginAllowed(origin?: string | null): boolean {
  // Richieste server-to-server e health check non inviano Origin.
  if (!origin) return true;
  return config.corsOrigins.includes(origin);
}
