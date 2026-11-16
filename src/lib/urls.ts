const ALLOWED_LANDING_HOSTS = new Set([
  "www.allmedfisio.it",
  "allmedfisio.it",
]);

/**
 * Consente il redirect solo verso la landing ufficiale AllMed in HTTPS.
 * Protegge da open redirect / phishing tramite link costruiti ad hoc.
 */
export function isSafeLandingUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      ALLOWED_LANDING_HOSTS.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/** Immagini del ticket: solo URL HTTPS assoluti. */
export function isSafeHttpsImageUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return false;
  }
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}
