"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isSafeLandingUrl = isSafeLandingUrl;
exports.isSafeHttpsImageUrl = isSafeHttpsImageUrl;
const ALLOWED_LANDING_HOSTS = new Set([
    "www.allmedfisio.it",
    "allmedfisio.it",
]);
/**
 * Consente il redirect solo verso la landing ufficiale AllMed in HTTPS.
 * Protegge da open redirect / phishing tramite link costruiti ad hoc.
 */
function isSafeLandingUrl(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
        return false;
    }
    try {
        const url = new URL(value);
        return (url.protocol === "https:" &&
            ALLOWED_LANDING_HOSTS.has(url.hostname.toLowerCase()));
    }
    catch (_a) {
        return false;
    }
}
/** Immagini del ticket: solo URL HTTPS assoluti. */
function isSafeHttpsImageUrl(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
        return false;
    }
    try {
        return new URL(value).protocol === "https:";
    }
    catch (_a) {
        return false;
    }
}
