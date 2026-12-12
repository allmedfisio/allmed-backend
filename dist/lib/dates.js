"use strict";
/**
 * Conversioni di date tra SQL Server e API.
 *
 * SQL Server salva gli orari operativi come ora locale Europe/Rome senza
 * fuso (DATETIME2). Il driver `mssql`/`tedious` restituisce un `Date` i cui
 * componenti UTC coincidono con l'ora salvata: per questo si usa
 * `toISOString()` senza convertire il fuso, altrimenti si sposterebbe
 * l'orario di un'ora (o due in estate).
 *
 * I timestamp tecnici (es. `sent_at`) sono invece UTC e vanno esposti con
 * la `Z` finale.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.toLocalIso = toLocalIso;
exports.toDateOnly = toDateOnly;
exports.toUtcIso = toUtcIso;
exports.normalizeAppointmentTime = normalizeAppointmentTime;
exports.todayInRome = todayInRome;
exports.isUuid = isUuid;
// Accetta anche i secondi frazionari e un eventuale suffisso di fuso
// (`Z` o `+02:00`) prodotto da ion-datetime/JS. I componenti wall-clock
// restano quelli locali: il gestionale non converte mai il fuso.
const LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,7})?(?:Z|[+-]\d{2}:?\d{2})?$/;
/** "YYYY-MM-DDTHH:mm:ss" per un datetime2 locale, senza fuso. */
function toLocalIso(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value === "string")
        return value.replace(" ", "T").slice(0, 19);
    if (Number.isNaN(value.getTime()))
        return null;
    return value.toISOString().slice(0, 19);
}
/** "YYYY-MM-DD" per una colonna DATE. */
function toDateOnly(value) {
    const iso = toLocalIso(value);
    return iso ? iso.slice(0, 10) : null;
}
/** ISO 8601 completo con `Z` per i timestamp UTC. */
function toUtcIso(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value === "string")
        return value;
    if (Number.isNaN(value.getTime()))
        return null;
    return value.toISOString();
}
/**
 * Valida e normalizza un orario inviato dal frontend
 * (`YYYY-MM-DDTHH:mm`, `...:ss`, `...:ss.SSS`, con o senza suffisso di fuso).
 * Restituisce null se la data non esiste (es. 31 febbraio).
 */
function normalizeAppointmentTime(value) {
    const match = LOCAL_DATETIME.exec(value.trim());
    if (!match)
        return null;
    const [, year, month, day, hour, minute, second] = match;
    const y = Number(year);
    const mo = Number(month);
    const d = Number(day);
    const h = Number(hour);
    const mi = Number(minute);
    const s = second === undefined ? 0 : Number(second);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) {
        return null;
    }
    const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
    if (date.getUTCFullYear() !== y ||
        date.getUTCMonth() !== mo - 1 ||
        date.getUTCDate() !== d ||
        date.getUTCHours() !== h ||
        date.getUTCMinutes() !== mi) {
        return null;
    }
    const pad = (n) => (n < 10 ? `0${n}` : String(n));
    return `${year}-${month}-${day}T${pad(h)}:${pad(mi)}:${pad(s)}`;
}
/** Data odierna nel fuso della clinica, "YYYY-MM-DD". */
function todayInRome() {
    // en-CA produce direttamente il formato ISO YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Rome",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(new Date());
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Gli ID AllMedDB sono UNIQUEIDENTIFIER: evita errori SQL su input arbitrari. */
function isUuid(value) {
    return typeof value === "string" && UUID.test(value);
}
