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
const auth_1 = require("./auth");
const firebase_1 = require("../firebase");
function setupWhatsappRoutes() {
    const router = (0, express_1.Router)();
    router.use(auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"));
    const OPENWA_URL = process.env.OPENWA_API_URL || "http://localhost:2785/api";
    const OPENWA_KEY = process.env.OPENWA_API_KEY || "";
    const SESSION_ID = process.env.OPENWA_SESSION_ID || "";
    const BACKEND_URL = process.env.BACKEND_PUBLIC_URL || "http://localhost:5000";
    /* ── POST /send — invia messaggio WhatsApp ── */
    router.post("/send", (req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const { phoneNumber, patientName, landingLink, patientId } = req.body;
            if (!phoneNumber || !patientName) {
                res
                    .status(400)
                    .json({ error: "phoneNumber e patientName obbligatori" });
                return;
            }
            /* ── Sanitizzazione numero ── */
            let cleanNumber = phoneNumber
                .replace(/[+\s\-()]/g, "")
                .replace(/^0+/, "");
            if (cleanNumber.startsWith("00"))
                cleanNumber = cleanNumber.slice(2);
            if (!cleanNumber.startsWith("39"))
                cleanNumber = "39" + cleanNumber;
            // Valida che il numero contenga solo cifre e sia di lunghezza corretta
            const digits = cleanNumber.replace(/\D/g, "");
            if (digits.length < 10 || digits.length > 15 || digits !== cleanNumber) {
                res
                    .status(400)
                    .json({ error: `Numero di telefono non valido: "${phoneNumber}"` });
                return;
            }
            const chatId = `${digits}@c.us`;
            /* ── Pulisci nome (rimuovi data di nascita) ── */
            const cleanName = patientName
                .replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "")
                .trim();
            /* ── Link tracciamento ── */
            const finalLandingLink = landingLink ||
                "https://www.allmedfisio.it/recensione/?n=" +
                    encodeURIComponent(cleanName);
            // Genera slug dal nome paziente (per URL più invitante)
            const patientSlug = cleanName
                .toLowerCase()
                .replace(/\s+/g, "-")
                .replace(/[^a-z0-9\-]/g, "")
                .replace(/-+/g, "-")
                .replace(/^-|-$/g, "");
            // Hash corto per il lookup (più invitante di un UUID intero)
            const shortHash = crypto_1.default.randomBytes(4).toString("hex");
            // Il link nel messaggio WhatsApp ora ha la forma: /r/paolo-zuccaro/a1b2c3d4
            // Il paziente vede il proprio nome → più rassicurante e cliccabile
            const trackingLink = `${BACKEND_URL}/r/${patientSlug}/${shortHash}`;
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
                res.status(503).json({
                    error: "Servizio WhatsApp non configurato",
                    preview: { chatId, message },
                });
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
                const errBody = yield response.text();
                console.error(`OpenWA error ${response.status}: ${errBody}`);
                res.status(502).json({ error: `Errore OpenWA: ${response.status}` });
                return;
            }
            const result = yield response.json();
            console.log(`✅ WhatsApp inviato a ${cleanName} (${chatId})`);
            /* ── Salva tracciamento su Firestore ── */
            try {
                yield firebase_1.db.collection("whatsapp_messages").add({
                    patient_id: patientId || null,
                    patient_name: patientName,
                    phone: phoneNumber,
                    chat_id: chatId,
                    short_hash: shortHash,
                    patient_slug: patientSlug,
                    sent_at: new Date().toISOString(),
                    message_id: result.id || null,
                    clicked_at: null,
                    click_ip: null,
                    click_user_agent: null,
                    landing_link: finalLandingLink,
                });
            }
            catch (firestoreErr) {
                console.error("⚠️ Errore salvataggio tracciamento Firestore:", firestoreErr.message);
                // Non blocchiamo la risposta — il messaggio è stato inviato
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
            console.error("❌ WhatsApp send error:", error.message);
            res.status(500).json({ error: error.message });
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
            res.json({ connected: false, error: error.message });
        }
    }));
    return router;
}
