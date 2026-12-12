"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.UPLOADS_DIR = void 0;
exports.publicBaseUrl = publicBaseUrl;
require("dotenv/config");
const path_1 = __importDefault(require("path"));
/**
 * Cartella delle immagini caricate (ticket promozionali).
 * In sviluppo punta a `src/uploads`, dopo la build a `dist/uploads`:
 * è la stessa cartella servita da `express.static` in `index.ts`.
 * `UPLOADS_DIR` permette di spostarla su un disco scrivibile dal servizio
 * (es. `D:\AllMed\uploads`) senza toccare il codice.
 */
exports.UPLOADS_DIR = process.env.UPLOADS_DIR
    ? path_1.default.resolve(process.env.UPLOADS_DIR)
    : path_1.default.resolve(__dirname, "..", "uploads");
/** Base pubblica del backend, per costruire URL assoluti delle immagini. */
function publicBaseUrl() {
    return (process.env.BACKEND_PUBLIC_URL || "http://localhost:5000").replace(/\/+$/, "");
}
