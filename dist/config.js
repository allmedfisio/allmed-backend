"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.config = void 0;
exports.isOriginAllowed = isOriginAllowed;
const dotenv_1 = __importDefault(require("dotenv"));
// Deve essere il primo import applicativo: le altre parti del backend
// leggono process.env al momento del caricamento del modulo.
dotenv_1.default.config();
function fatal(message) {
    console.error(`\n[CONFIG] ${message}\n`);
    process.exit(1);
}
function readJwtSecret() {
    const secret = (process.env.JWT_SECRET_KEY || "").trim();
    if (!secret) {
        fatal("JWT_SECRET_KEY non impostata. " +
            "Configura una secret casuale di almeno 32 caratteri " +
            "(file .env sul server della clinica, oppure variabile d'ambiente).");
    }
    if (secret.length < 32) {
        fatal("JWT_SECRET_KEY troppo corta: servono almeno 32 caratteri. " +
            "Genera un valore con: openssl rand -hex 64");
    }
    return secret;
}
const DEFAULT_CORS_ORIGINS = [
    "https://app.allmedfisio.it",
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
function readCorsOrigins() {
    const raw = (process.env.CORS_ORIGINS || "").trim();
    const values = raw ? raw.split(",") : DEFAULT_CORS_ORIGINS;
    return values.map((value) => value.trim()).filter(Boolean);
}
exports.config = {
    port: Number(process.env.PORT) || 5000,
    // Interfaccia di ascolto: 127.0.0.1 se il backend è raggiunto solo da
    // Funnel/reverse proxy locali, 0.0.0.0 per accettare anche la LAN.
    host: process.env.HOST || "0.0.0.0",
    jwtSecret: readJwtSecret(),
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || "12h",
    corsOrigins: readCorsOrigins(),
    // Attivo solo dietro un reverse proxy fidato (IIS/Caddy/Nginx): senza
    // proxy, accettare X-Forwarded-For permetterebbe di falsificare l'IP
    // usato dal rate limit. In on-prem il default sicuro è disattivato.
    trustProxy: process.env.TRUST_PROXY === "true",
    // Usato solo dai test locali: evita il polling SQL.
    realtimeDisabled: process.env.REALTIME_DISABLED === "1",
};
function isOriginAllowed(origin) {
    // Richieste server-to-server e health check non inviano Origin.
    if (!origin)
        return true;
    return exports.config.corsOrigins.includes(origin);
}
