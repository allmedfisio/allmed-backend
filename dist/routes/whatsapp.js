"use strict";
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
exports.setupWhatsappRoutes = setupWhatsappRoutes;
const express_1 = require("express");
const crypto_1 = __importDefault(require("crypto"));
const zod_1 = require("zod");
const auth_1 = require("./auth");
const db_1 = require("../db");
const dates_1 = require("../lib/dates");
const urls_1 = require("../lib/urls");
const sendSchema = zod_1.z
    .object({
    phoneNumber: zod_1.z.string().trim().min(5).max(30),
    patientName: zod_1.z.string().trim().min(1).max(200),
    landingLink: zod_1.z.string().trim().max(2048).optional(),
    patientId: zod_1.z.string().trim().max(200).optional(),
})
    .strict();
function setupWhatsappRoutes() {
    const router = (0, express_1.Router)();
    router.use(auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"));
    const OPENWA_URL = process.env.OPENWA_API_URL || "http://localhost:2785/api";
    const OPENWA_KEY = process.env.OPENWA_API_KEY || "";
    const SESSION_ID = process.env.OPENWA_SESSION_ID || "";
    const BACKEND_URL = (process.env.BACKEND_PUBLIC_URL || "http://localhost:5000").replace(/\/+$/, "");
    // Base dei link di recensione mostrati al paziente. Può essere un dominio
    // brandizzato (es. https://link.allmedfisio.it) che inoltra a BACKEND_URL.
    const TRACKING_URL = (process.env.PUBLIC_TRACKING_BASE_URL ||
        BACKEND_URL).replace(/\/+$/, "");
    /* ── POST /send — invia messaggio WhatsApp ── */
    router.post("/send", (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = sendSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: "Dati messaggio non validi" });
            return;
        }
        try {
            const { phoneNumber, patientName, landingLink, patientId } = parsed.data;
            /* ── Sanitizzazione numero ── */
            let cleanNumber = phoneNumber
                .replace(/[+\s\-()]/g, "")
                .replace(/^0+/, "");
            if (cleanNumber.startsWith("00"))
                cleanNumber = cleanNumber.slice(2);
            if (!cleanNumber.startsWith("39"))
                cleanNumber = "39" + cleanNumber;
            const digits = cleanNumber.replace(/\D/g, "");
            if (digits.length < 10 || digits.length > 15 || digits !== cleanNumber) {
                res.status(400).json({ error: "Numero di telefono non valido" });
                return;
            }
            const chatId = `${digits}@c.us`;
            /* ── Pulisci nome (rimuovi data di nascita) ── */
            const cleanName = patientName
                .replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "")
                .trim();
            /* ── Link tracciamento ── */
            const finalLandingLink = landingLink && landingLink.length > 0
                ? landingLink
                : "https://www.allmedfisio.it/recensione/?n=" +
                    encodeURIComponent(cleanName);
            // Solo la landing ufficiale: niente open redirect verso domini esterni.
            if (!(0, urls_1.isSafeLandingUrl)(finalLandingLink)) {
                res.status(400).json({ error: "Link di destinazione non consentito" });
                return;
            }
            // Consenso: se il paziente ha diniegoSMS, niente invio.
            if (patientId && (0, dates_1.isUuid)(patientId)) {
                const patient = yield (0, db_1.queryOne)(`SELECT sms_optout FROM dbo.patients WHERE id = @id`, { id: patientId });
                if (patient === null || patient === void 0 ? void 0 : patient.sms_optout) {
                    res.status(409).json({ error: "Il paziente non acconsente all'invio" });
                    return;
                }
            }
            const patientSlug = cleanName
                .toLowerCase()
                .replace(/\s+/g, "-")
                .replace(/[^a-z0-9\-]/g, "")
                .replace(/-+/g, "-")
                .replace(/^-|-$/g, "")
                .slice(0, 60) || "paziente";
            // 64 bit casuali: lookup praticamente senza collisioni.
            const shortHash = crypto_1.default.randomBytes(8).toString("hex");
            const trackingLink = `${TRACKING_URL}/r/${patientSlug}/${shortHash}`;
            const message = [
                `\u{1F44B} *Gentile ${cleanName}*,`,
                ``,
                `grazie per aver scelto *ALLMEDfisio* per la tua salute`,
                ``,
                `Ci farebbe molto piacere conoscere la tua opinione sull’esperienza nel nostro centro.`,
                ``,
                `Puoi lasciare una recensione qui: \u{1F447}`,
                `${trackingLink}`,
                ``,
                `Il tuo feedback ci aiuta a migliorare ogni giorno. A presto! \u{1F64F}`,
            ].join("\n");
            /* ── Chiamata OpenWA ── */
            if (!OPENWA_KEY || !SESSION_ID) {
                console.warn("⚠️ OpenWA non configurato (manca OPENWA_API_KEY o OPENWA_SESSION_ID). Messaggio NON inviato.");
                res.status(503).json({ error: "Servizio WhatsApp non configurato" });
                return;
            }
            const response = yield fetch(`${OPENWA_URL}/sessions/${SESSION_ID}/messages/send-text`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-API-Key": OPENWA_KEY,
                },
                body: JSON.stringify({ chatId, text: message }),
            });
            if (!response.ok) {
                console.error(`[WA] OpenWA ha risposto ${response.status}`);
                res.status(502).json({ error: `Errore OpenWA: ${response.status}` });
                return;
            }
            const result = yield response.json();
            console.log(`[WA] Messaggio inviato correttamente`);
            /* ── Salva tracciamento su AllMedDB ── */
            try {
                yield (0, db_1.query)(`INSERT INTO dbo.whatsapp_messages
             (patient_id, patient_name, phone, chat_id, short_hash,
              patient_slug, message_id, landing_link)
           VALUES
             (@patient_id, @patient_name,
              @phone, @chat_id, @short_hash, @patient_slug, @message_id,
              @landing_link)`, {
                    // L'id arriva dal frontend: se non è un UUID valido lo si salva
                    // come NULL, evitando errori di conversione SQL.
                    patient_id: patientId && (0, dates_1.isUuid)(patientId) ? patientId : null,
                    patient_name: patientName,
                    phone: phoneNumber,
                    chat_id: chatId,
                    short_hash: shortHash,
                    patient_slug: patientSlug,
                    message_id: result.id != null ? String(result.id) : null,
                    landing_link: finalLandingLink,
                });
            }
            catch (dbErr) {
                // L'invio è già avvenuto: un errore di tracciamento non deve
                // trasformarsi in un errore per l'utente.
                console.error("⚠️ Errore salvataggio tracciamento:", (dbErr === null || dbErr === void 0 ? void 0 : dbErr.message) || dbErr);
            }
            // Marca l'esito sul paziente: icona verde persistente in segreteria.
            if (patientId && (0, dates_1.isUuid)(patientId)) {
                yield (0, db_1.query)(`UPDATE dbo.patients
              SET whatsapp_sent_at = SYSUTCDATETIME(),
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`, { id: patientId }).catch(() => { });
            }
            res.json({
                success: true,
                patientName: cleanName,
                chatId,
                messageId: result.id || null,
                shortHash,
                patientSlug,
            });
        }
        catch (error) {
            console.error("[WA] Errore invio:", error === null || error === void 0 ? void 0 : error.message);
            res.status(500).json({ error: "Errore interno del server" });
        }
    }));
    /* ── GET /status — verifica connessione OpenWA ── */
    router.get("/status", (_req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            if (!OPENWA_KEY || !SESSION_ID) {
                res.json({ connected: false, reason: "not_configured" });
                return;
            }
            const response = yield fetch(`${OPENWA_URL}/sessions/${SESSION_ID}`, {
                headers: { "X-API-Key": OPENWA_KEY },
            });
            if (!response.ok)
                throw new Error(`Status ${response.status}`);
            const data = yield response.json();
            res.json({ connected: true, session: data });
        }
        catch (error) {
            res.json({
                connected: false,
                error: "Connessione OpenWA non disponibile",
            });
        }
    }));
    return router;
}
