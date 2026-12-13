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
exports.setupSyncRoutes = setupSyncRoutes;
const express_1 = __importDefault(require("express"));
const auth_1 = require("./auth");
const db_1 = require("../db");
const dates_1 = require("../lib/dates");
const router = express_1.default.Router();
const syncIntervalMs = (() => {
    const parsed = Number(process.env.MEDISTUDIO_SYNC_INTERVAL_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 30000;
})();
const staleAfterMs = (() => {
    const parsed = Number(process.env.MEDISTUDIO_SYNC_STALE_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 120000;
})();
function setupSyncRoutes() {
    // Ultimo esito del sync + eventuali segnalazioni da gestire.
    router.get("/status", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (_req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a, _b, _c;
        try {
            const last = yield (0, db_1.queryOne)(`SELECT TOP (1) id, source, started_at, finished_at, status,
                  appointments_read, patients_created, patients_updated,
                  patients_skipped, patients_cancelled, patients_moved,
                  error_message
             FROM dbo.sync_log
            ORDER BY started_at DESC, id DESC`);
            const pending = yield (0, db_1.queryOne)(`SELECT COUNT(*) AS pending_events
             FROM dbo.patients
            WHERE medistudio_event IS NOT NULL
              AND status IN ('prenotato', 'in_attesa', 'in_visita')`);
            const reference = (_b = (_a = last === null || last === void 0 ? void 0 : last.finished_at) !== null && _a !== void 0 ? _a : last === null || last === void 0 ? void 0 : last.started_at) !== null && _b !== void 0 ? _b : null;
            const ageMs = reference ? Date.now() - reference.getTime() : null;
            res.json({
                source: "medistudio",
                intervalMs: syncIntervalMs,
                staleAfterMs,
                stale: ageMs === null || ageMs > staleAfterMs,
                ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
                pendingEvents: (_c = pending === null || pending === void 0 ? void 0 : pending.pending_events) !== null && _c !== void 0 ? _c : 0,
                lastRun: last
                    ? {
                        id: last.id,
                        startedAt: (0, dates_1.toUtcIso)(last.started_at),
                        finishedAt: (0, dates_1.toUtcIso)(last.finished_at),
                        status: last.status,
                        appointmentsRead: last.appointments_read,
                        patientsCreated: last.patients_created,
                        patientsUpdated: last.patients_updated,
                        patientsSkipped: last.patients_skipped,
                        patientsCancelled: last.patients_cancelled,
                        patientsMoved: last.patients_moved,
                        errorMessage: last.error_message,
                    }
                    : null,
            });
        }
        catch (err) {
            console.error("[SYNC] Stato non disponibile:", (err === null || err === void 0 ? void 0 : err.message) || err);
            res.status(503).json({ error: "Stato sync non disponibile" });
        }
    }));
    // Presa visione di uno spostamento/disdetta segnalato da Medistudio.
    // Non tocca stato, numero o orario: toglie solo il badge.
    router.post("/patients/:id/ack", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const id = String(req.params.id || "");
        if (!(0, dates_1.isUuid)(id)) {
            res.status(400).json({ error: "Paziente non valido" });
            return;
        }
        try {
            const rows = yield (0, db_1.query)(`UPDATE dbo.patients
              SET medistudio_event = NULL
            OUTPUT INSERTED.id
            WHERE id = @id AND medistudio_event IS NOT NULL`, { id });
            if (rows.length === 0) {
                res.status(404).json({ error: "Nessuna segnalazione da chiudere" });
                return;
            }
            res.status(204).end();
        }
        catch (err) {
            console.error("[SYNC] Presa visione fallita:", (err === null || err === void 0 ? void 0 : err.message) || err);
            res.status(500).json({ error: "Errore interno del server" });
        }
    }));
    return router;
}
