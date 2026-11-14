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
Object.defineProperty(exports, "__esModule", { value: true });
exports.setupMarketingRoutes = setupMarketingRoutes;
const express_1 = require("express");
const auth_1 = require("./auth");
const firebase_1 = require("../firebase");
function setupMarketingRoutes() {
    const router = (0, express_1.Router)();
    /* ── GET /r/:patientSlug/:shortHash — click redirect (PUBBLICO) ── */
    router.get("/r/:patientSlug/:shortHash", (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a;
        try {
            const { shortHash } = req.params;
            // Cerca il messaggio per short_hash
            const snapshot = yield firebase_1.db
                .collection("whatsapp_messages")
                .where("short_hash", "==", shortHash)
                .limit(1)
                .get();
            if (!snapshot.empty) {
                const doc = snapshot.docs[0];
                const data = doc.data();
                // Registra il click solo se è il primo
                if (!data["clicked_at"]) {
                    yield doc.ref.update({
                        clicked_at: new Date().toISOString(),
                        click_ip: req.ip || ((_a = req.connection) === null || _a === void 0 ? void 0 : _a.remoteAddress) || null,
                        click_user_agent: req.headers["user-agent"] || null,
                    });
                    console.log(`🔗 Click registrato: ${data.patient_name} → ${data.landing_link}`);
                }
                // Redirect alla landing page originale (con il nome del paziente preservato)
                res.redirect(302, data.landing_link);
                return;
            }
            // Short hash non trovato — redirect alla homepage
            console.warn(`⚠️ Short hash non trovato: ${shortHash}`);
            res.redirect(302, "https://www.allmedfisio.it/");
        }
        catch (error) {
            console.error("❌ Errore redirect tracking:", error.message);
            // In caso di errore, redirect alla homepage comunque
            res.redirect(302, "https://www.allmedfisio.it/");
        }
    }));
    /* ── GET /marketing/stats — statistiche messaggi WhatsApp (PROTETTO) ── */
    router.get("/marketing/stats", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a;
        try {
            const days = parseInt(req.query.days) || 30;
            // Tutti i messaggi
            const allSnapshot = yield firebase_1.db
                .collection("whatsapp_messages")
                .orderBy("sent_at", "desc")
                .get();
            const allMessages = allSnapshot.docs.map((doc) => (Object.assign({ id: doc.id }, doc.data())));
            const total_sent = allMessages.length;
            const total_clicked = allMessages.filter((m) => m.clicked_at).length;
            const click_rate = total_sent > 0 ? (total_clicked / total_sent) * 100 : 0;
            // Raggruppa per giorno
            const now = new Date();
            const cutoff = new Date();
            cutoff.setDate(cutoff.getDate() - days);
            const dayMap = {};
            // Inizializza tutti i giorni del periodo
            for (let d = new Date(cutoff); d <= now; d.setDate(d.getDate() + 1)) {
                const key = d.toISOString().slice(0, 10);
                dayMap[key] = { sent: 0, clicked: 0 };
            }
            for (const msg of allMessages) {
                const sentDate = (_a = msg.sent_at) === null || _a === void 0 ? void 0 : _a.slice(0, 10);
                if (sentDate && dayMap[sentDate]) {
                    dayMap[sentDate].sent++;
                    if (msg.clicked_at) {
                        dayMap[sentDate].clicked++;
                    }
                }
            }
            const by_day = Object.entries(dayMap).map(([date, counts]) => (Object.assign({ date }, counts)));
            // Ultimi 20 messaggi
            const recent = allMessages.slice(0, 20).map((m) => ({
                patient_name: m.patient_name,
                phone: m.phone,
                sent_at: m.sent_at,
                clicked_at: m.clicked_at || null,
            }));
            res.json({
                total_sent,
                total_clicked,
                click_rate: Math.round(click_rate * 10) / 10,
                by_day,
                recent,
            });
        }
        catch (error) {
            console.error("❌ Errore stats marketing:", error.message);
            res.status(500).json({ error: error.message });
        }
    }));
    return router;
}
