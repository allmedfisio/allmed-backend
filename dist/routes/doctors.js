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
exports.setupDoctorRoutes = setupDoctorRoutes;
const express_1 = __importDefault(require("express"));
const zod_1 = require("zod");
const auth_1 = require("./auth");
const db_1 = require("../db");
const dates_1 = require("../lib/dates");
const router = express_1.default.Router();
const createDoctorSchema = zod_1.z
    .object({
    name: zod_1.z.string().trim().min(1).max(200),
    study: zod_1.z.union([zod_1.z.string().trim().min(1).max(50), zod_1.z.number().finite()]),
    medistudio_doctor_id: zod_1.z.number().int().positive().optional(),
})
    .strict();
const lastPatientSchema = zod_1.z
    .object({
    last_patient: zod_1.z.string().trim().min(1).max(200),
})
    .strict();
function extractLastName(fullName) {
    const cleanName = fullName
        .replace(/^(Dott\.|Dott\.ssa|D\.O\.)\s*/i, "")
        .trim();
    const parts = cleanName.split(/\s+/);
    return (parts[0] || "").toLowerCase();
}
function setupDoctorRoutes() {
    // Aggiungere un nuovo medico
    router.post("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = createDoctorSchema.safeParse(req.body);
        if (!parsed.success) {
            return res
                .status(400)
                .json({ error: "Nome e studio sono obbligatori" });
        }
        try {
            const { name, study, medistudio_doctor_id } = parsed.data;
            const rows = yield (0, db_1.query)(`INSERT INTO dbo.doctors (name, study, medistudio_doctor_id)
           OUTPUT INSERTED.id, INSERTED.name, INSERTED.study,
                  INSERTED.medistudio_doctor_id
           VALUES (@name, @study, @medistudio_doctor_id)`, {
                name,
                study: String(study),
                medistudio_doctor_id: medistudio_doctor_id !== null && medistudio_doctor_id !== void 0 ? medistudio_doctor_id : null,
            });
            res.json(rows[0]);
        }
        catch (err) {
            console.error("[DOCTORS] Errore creazione medico:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Ottenere i medici attivi e (solo per admin/segreteria) l'ultimo paziente chiamato
    router.get("/active-doctors", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico", "sala-attesa"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a, _b;
        try {
            const rows = yield (0, db_1.query)(`SELECT d.id, d.name, d.study, d.last_patient
             FROM dbo.doctors d
             LEFT JOIN dbo.medistudio_doctors m
               ON m.medistudio_doctor_id = d.medistudio_doctor_id
            WHERE d.medistudio_doctor_id IS NULL
               OR (m.obsoleto = 0 AND m.nascosto_agenda = 0)
            ORDER BY d.created_at ASC, d.id ASC`);
            const includeLastPatient = ((_a = req.user) === null || _a === void 0 ? void 0 : _a.role) === "admin" || ((_b = req.user) === null || _b === void 0 ? void 0 : _b.role) === "segreteria";
            const doctors = rows.map((row) => {
                var _a;
                const doctor = {
                    id: row.id,
                    name: row.name,
                    study: row.study,
                };
                if (includeLastPatient) {
                    doctor.last_patient = (_a = row.last_patient) !== null && _a !== void 0 ? _a : null;
                }
                return doctor;
            });
            res.json(doctors);
        }
        catch (err) {
            console.error("[DOCTORS] Errore active-doctors:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Aggiornare ultimo paziente chiamato del medico
    router.put("/:id/call", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = lastPatientSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: "Dati non validi" });
            return;
        }
        const id = String(req.params.id);
        if (!(0, dates_1.isUuid)(id)) {
            res.status(404).json({ error: "Medico non trovato" });
            return;
        }
        try {
            const updated = yield (0, db_1.query)(`UPDATE dbo.doctors
              SET last_patient = @last_patient,
                  updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.id
            WHERE id = @id`, { id, last_patient: parsed.data.last_patient });
            if (updated.length === 0) {
                res.status(404).json({ error: "Medico non trovato" });
                return;
            }
            res.json({
                message: "Paziente aggiunto come ultimo paziente al medico",
            });
        }
        catch (err) {
            console.error("[DOCTORS] Errore aggiornamento ultimo paziente:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Rimuovere un medico dalla lista
    router.delete("/:id", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const id = String(req.params.id);
        // Idempotente come Firestore: un id inesistente non è un errore.
        if (!(0, dates_1.isUuid)(id)) {
            res.json({ message: "Medico rimosso" });
            return;
        }
        try {
            yield (0, db_1.withTransaction)((transaction) => __awaiter(this, void 0, void 0, function* () {
                // Prima chiudiamo le visite in corso: il FK ON DELETE SET NULL
                // azzererebbe assigned_doctor_id e perderemmo il collegamento.
                yield (0, db_1.txQuery)(transaction, `UPDATE dbo.patients
                SET status = 'completato', updated_at = SYSUTCDATETIME()
              WHERE assigned_doctor_id = @doctor_id
                AND status = 'in_visita'`, { doctor_id: id });
                yield (0, db_1.txQuery)(transaction, `DELETE FROM dbo.doctors WHERE id = @id`, {
                    id,
                });
            }));
            res.json({ message: "Medico rimosso" });
        }
        catch (err) {
            console.error("[DOCTORS] Errore rimozione medico:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // ========== DOCTOR-LIST Routes ==========
    // Ottenere TUTTI i medici con i loro dati (sia attivi che non)
    router.get("/all-doctors", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (_req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const medistudioDoctors = yield (0, db_1.query)(`SELECT medistudio_doctor_id, name, study
             FROM dbo.medistudio_doctors
            WHERE obsoleto = 0 AND nascosto_agenda = 0`);
            const activeDoctors = yield (0, db_1.query)(`SELECT d.id, d.name, d.study, d.medistudio_doctor_id
             FROM dbo.doctors d
             LEFT JOIN dbo.medistudio_doctors m
               ON m.medistudio_doctor_id = d.medistudio_doctor_id
            WHERE d.medistudio_doctor_id IS NULL
               OR (m.obsoleto = 0 AND m.nascosto_agenda = 0)`);
            const byName = new Map(activeDoctors.map((doctor) => [
                doctor.name,
                {
                    id: doctor.id,
                    name: doctor.name,
                    study: doctor.study,
                    medistudio_doctor_id: doctor.medistudio_doctor_id,
                },
            ]));
            const allDoctors = medistudioDoctors.map((doctor) => {
                var _a;
                const active = byName.get(doctor.name);
                if (active) {
                    return {
                        id: active.id,
                        name: active.name,
                        study: active.study,
                        medistudio_doctor_id: (_a = active.medistudio_doctor_id) !== null && _a !== void 0 ? _a : doctor.medistudio_doctor_id,
                    };
                }
                return {
                    id: `medistudio-${doctor.medistudio_doctor_id}`,
                    name: doctor.name,
                    study: doctor.study || "N/A",
                    medistudio_doctor_id: doctor.medistudio_doctor_id,
                };
            });
            for (const active of activeDoctors) {
                if (!allDoctors.some((d) => d.name === active.name)) {
                    allDoctors.push({
                        id: active.id,
                        name: active.name,
                        study: active.study,
                        medistudio_doctor_id: active.medistudio_doctor_id,
                    });
                }
            }
            allDoctors.sort((a, b) => extractLastName(a.name).localeCompare(extractLastName(b.name), "it"));
            res.json(allDoctors);
        }
        catch (err) {
            console.error("[DOCTORS] Errore all-doctors:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Ottenere la lista di tutti i nomi dei medici disponibili
    router.get("/doctor-list", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (_req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const rows = yield (0, db_1.query)(`SELECT medistudio_doctor_id, name, study
             FROM dbo.medistudio_doctors
            WHERE obsoleto = 0 AND nascosto_agenda = 0
            ORDER BY name`);
            res.json(rows);
        }
        catch (err) {
            console.error("[DOCTORS] Errore doctor-list:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    return router;
}
