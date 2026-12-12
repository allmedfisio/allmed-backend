import "dotenv/config";
import path from "path";

/**
 * Cartella delle immagini caricate (ticket promozionali).
 * In sviluppo punta a `src/uploads`, dopo la build a `dist/uploads`:
 * è la stessa cartella servita da `express.static` in `index.ts`.
 * `UPLOADS_DIR` permette di spostarla su un disco scrivibile dal servizio
 * (es. `D:\AllMed\uploads`) senza toccare il codice.
 */
export const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.resolve(__dirname, "..", "uploads");

/** Base pubblica del backend, per costruire URL assoluti delle immagini. */
export function publicBaseUrl(): string {
  return (process.env.BACKEND_PUBLIC_URL || "http://localhost:5000").replace(
    /\/+$/,
    "",
  );
}
