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
const db_1 = require("../db");
const urls_1 = require("../lib/urls");
const rows_1 = require("../lib/rows");
const FALLBACK_URL = "https://www.allmedfisio.it/";
function setupMarketingRoutes() {
    const router = (0, express_1.Router)();
    /* ── GET /r/:patientSlug/:shortHash — click redirect (PUBBLICO) ── */
    router.get("/r/:patientSlug/:shortHash", (req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const { shortHash } = req.params;
            if (typeof shortHash !== "string" ||
                !/^[a-f0-9]{8,64}$/i.test(shortHash)) {
                res.redirect(302, FALLBACK_URL);
                return;
            }
            const message = yield (0, db_1.queryOne)(`SELECT TOP (1) id, landing_link, clicked_at
           FROM dbo.whatsapp_messages
          WHERE short_hash = @short_hash`, { short_hash: shortHash });
            if (message) {
                // Data minimization: registriamo il click, non IP e user-agent.
                if (!message.clicked_at) {
                    yield (0, db_1.query)(`UPDATE dbo.whatsapp_messages
                SET clicked_at = SYSUTCDATETIME()
              WHERE id = @id AND clicked_at IS NULL`, { id: message.id });
                    console.log("[MARKETING] Click registrato");
                }
                const target = (0, urls_1.isSafeLandingUrl)(message.landing_link)
                    ? message.landing_link
                    : FALLBACK_URL;
                res.redirect(302, target);
                return;
            }
            res.redirect(302, FALLBACK_URL);
        }
        catch (error) {
            console.error("[MARKETING] Errore redirect tracking:", error === null || error === void 0 ? void 0 : error.message);
            res.redirect(302, FALLBACK_URL);
        }
    }));
    /* ── GET /marketing/stats — statistiche messaggi WhatsApp (PROTETTO) ── */
    router.get("/marketing/stats", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a;
        try {
            const requestedDays = parseInt(req.query.days, 10);
            const days = Number.isFinite(requestedDays) && requestedDays > 0
                ? Math.min(requestedDays, 365)
                : 30;
            const rows = yield (0, db_1.query)(`SELECT TOP (5000) id, patient_name, phone, sent_at, clicked_at
             FROM dbo.whatsapp_messages
            ORDER BY sent_at DESC`);
            const allMessages = rows.map(rows_1.mapWhatsappMessage);
            const total_sent = allMessages.length;
            const total_clicked = allMessages.filter((m) => m.clicked_at).length;
            const click_rate = total_sent > 0 ? (total_clicked / total_sent) * 100 : 0;
            const now = new Date();
            const cutoff = new Date();
            cutoff.setDate(cutoff.getDate() - days);
            const dayMap = {};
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
            console.error("[MARKETING] Errore stats:", error === null || error === void 0 ? void 0 : error.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    return router;
}
