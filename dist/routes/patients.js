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
exports.setupPatientRoutes = setupPatientRoutes;
const express_1 = __importDefault(require("express"));
const zod_1 = require("zod");
const auth_1 = require("./auth");
const db_1 = require("../db");
const dates_1 = require("../lib/dates");
const rows_1 = require("../lib/rows");
const router = express_1.default.Router();
const patientStatus = zod_1.z.enum([
    "prenotato",
    "in_attesa",
    "in_visita",
    "completato",
    "in_archivio",
]);
const appointmentTimeSchema = zod_1.z
    .string()
    .trim()
    .min(1)
    .max(50)
    .refine((value) => (0, dates_1.normalizeAppointmentTime)(value) !== null, {
    message: "Data e ora non valide",
});
const createPatientSchema = zod_1.z
    .object({
    full_name: zod_1.z.string().trim().min(1).max(200),
    assigned_doctor: zod_1.z.string().trim().min(1).max(200),
    appointment_time: appointmentTimeSchema,
    status: patientStatus,
    phone: zod_1.z.string().trim().max(30).optional(),
    medistudio_doctor_id: zod_1.z.number().int().positive().optional(),
})
    .strict();
const updatePatientSchema = zod_1.z
    .object({
    full_name: zod_1.z.string().trim().min(1).max(200).optional(),
    assigned_doctor_name: zod_1.z.string().trim().min(1).max(200).optional(),
    appointment_time: appointmentTimeSchema.optional(),
    phone: zod_1.z.string().trim().max(30).optional(),
})
    .strict();
const bulkPatientSchema = zod_1.z
    .object({
    full_name: zod_1.z.string().trim().min(1).max(200),
    appointment_time: appointmentTimeSchema,
    assigned_doctor: zod_1.z.string().trim().max(200).optional(),
    status: patientStatus.optional(),
    phone: zod_1.z.string().trim().max(30).optional(),
    medistudio_doctor_id: zod_1.z.number().int().positive().optional(),
})
    .strict();
const bulkSchema = zod_1.z
    .object({
    data: zod_1.z.array(bulkPatientSchema).min(1).max(500),
})
    .strict();
/**
 * Risolve il medico per ID (se UUID) oppure per nome esatto.
 * Se non esiste, il paziente resta senza `assigned_doctor_id` e conserva
 * il nome digitato, come faceva Firestore.
 */
function resolveDoctor(assignedDoctor) {
    return __awaiter(this, void 0, void 0, function* () {
        if ((0, dates_1.isUuid)(assignedDoctor)) {
            const byId = yield (0, db_1.queryOne)(`SELECT id, name FROM dbo.doctors WHERE id = @id`, { id: assignedDoctor });
            if (byId)
                return { doctorId: byId.id, doctorName: byId.name };
        }
        const byName = yield (0, db_1.queryOne)(`SELECT TOP (1) id, name FROM dbo.doctors WHERE name = @name`, { name: assignedDoctor });
        if (byName)
            return { doctorId: byName.id, doctorName: byName.name };
        return { doctorName: assignedDoctor };
    });
}
/** Prossimo numero di coda globale (assegnato solo all'arrivo). */
function nextAssignedNumber() {
    return __awaiter(this, void 0, void 0, function* () {
        const rows = yield (0, db_1.query)(`SELECT NEXT VALUE FOR dbo.PatientNumberSeq AS n`);
        return rows[0].n;
    });
}
/** Inserisce un appuntamento e restituisce la riga completa (numero incluso se in_attesa). */
function insertPatient(input) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        const assignedNumber = input.status === "in_attesa" ? yield nextAssignedNumber() : null;
        const rows = yield (0, db_1.query)(`INSERT INTO dbo.patients
       (assigned_number, full_name, appointment_time, status,
        assigned_doctor_name, assigned_doctor_id, phone, medistudio_doctor_id,
        source)
     OUTPUT INSERTED.*
     VALUES (@assigned_number, @full_name, @appointment_time, @status,
             @doctor_name, @doctor_id, @phone, @medistudio_doctor_id,
             'manual')`, {
            assigned_number: assignedNumber,
            full_name: input.full_name,
            appointment_time: input.appointment_time,
            status: input.status,
            doctor_name: input.doctorName,
            doctor_id: input.status === "in_attesa" && input.doctorId ? input.doctorId : null,
            phone: input.phone && input.phone.length > 0 ? input.phone : null,
            medistudio_doctor_id: (_a = input.medistudioDoctorId) !== null && _a !== void 0 ? _a : null,
        });
        return (0, rows_1.mapPatient)(rows[0]);
    });
}
function setupPatientRoutes() {
    // Aggiungere un nuovo paziente
    router.post("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = createPatientSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Dati paziente non validi" });
        }
        try {
            const { full_name, assigned_doctor, appointment_time, status, phone, medistudio_doctor_id, } = parsed.data;
            const normalizedTime = (0, dates_1.normalizeAppointmentTime)(appointment_time);
            const existing = yield (0, db_1.queryOne)(`SELECT TOP (1) id
             FROM dbo.patients
            WHERE LOWER(LTRIM(RTRIM(full_name))) = LOWER(@full_name)
              AND appointment_time = @appointment_time`, { full_name, appointment_time: normalizedTime });
            if (existing) {
                res.status(409).json({
                    error: "Esiste già un appuntamento con lo stesso nome e orario (Medistudio o manuale)",
                });
                return;
            }
            const { doctorId, doctorName } = yield resolveDoctor(assigned_doctor);
            const patient = yield insertPatient({
                full_name,
                appointment_time: normalizedTime,
                status,
                doctorId,
                doctorName,
                phone,
                medistudioDoctorId: medistudio_doctor_id,
            });
            // Il polling SQL (realtime.ts) propaga ai client solo i campi
            // previsti per il loro ruolo.
            res.status(201).json(patient);
        }
        catch (err) {
            console.error("[PATIENTS] Errore creazione paziente:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore creazione paziente" });
        }
    }));
    // Bulk import da Excel
    router.post("/bulk", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = bulkSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                error: "Formato dati non valido (max 500 pazienti per import)",
            });
        }
        try {
            const created = [];
            const doctorCache = new Map();
            const cachedResolve = (name) => __awaiter(this, void 0, void 0, function* () {
                const cached = doctorCache.get(name);
                if (cached)
                    return cached;
                const resolved = yield resolveDoctor(name);
                doctorCache.set(name, resolved);
                return resolved;
            });
            for (const patient of parsed.data.data) {
                try {
                    const appointmentTime = (0, dates_1.normalizeAppointmentTime)(patient.appointment_time);
                    const duplicate = yield (0, db_1.queryOne)(`SELECT TOP (1) id
                 FROM dbo.patients
                WHERE full_name = @full_name
                  AND appointment_time = @appointment_time`, {
                        full_name: patient.full_name,
                        appointment_time: appointmentTime,
                    });
                    if (duplicate) {
                        continue;
                    }
                    let doctorId;
                    let doctorName = patient.assigned_doctor || "N/A";
                    if (patient.assigned_doctor) {
                        const resolved = yield cachedResolve(patient.assigned_doctor);
                        doctorId = resolved.doctorId;
                        doctorName = resolved.doctorName;
                    }
                    const createdPatient = yield insertPatient({
                        full_name: patient.full_name,
                        appointment_time: appointmentTime,
                        status: patient.status || "prenotato",
                        doctorId,
                        doctorName,
                        phone: patient.phone,
                        medistudioDoctorId: patient.medistudio_doctor_id,
                    });
                    created.push(createdPatient);
                }
                catch (innerErr) {
                    console.error("[PATIENTS] Errore singolo paziente nel bulk import:", innerErr === null || innerErr === void 0 ? void 0 : innerErr.message);
                }
            }
            res.status(201).json({ created, processed: parsed.data.data.length });
        }
        catch (err) {
            console.error("[PATIENTS] Errore bulk import:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Import pazienti non riuscito" });
        }
    }));
    // Ottenere la lista dei pazienti
    router.get("/waiting", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (_req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const rows = yield (0, db_1.query)(`SELECT * FROM dbo.patients
            ORDER BY assigned_number ASC, appointment_time ASC`);
            res.json(rows.map(rows_1.mapPatient));
        }
        catch (err) {
            console.error("[PATIENTS] Errore lettura pazienti:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    router.put("/:id/call", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const id = String(req.params.id);
        if (!(0, dates_1.isUuid)(id)) {
            res.status(404).json({ error: "Paziente non trovato" });
            return;
        }
        try {
            const patient = yield (0, db_1.queryOne)(`SELECT assigned_doctor_id FROM dbo.patients WHERE id = @id`, { id });
            if (!patient) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            const doctorId = patient.assigned_doctor_id;
            if (!doctorId) {
                res.status(400).json({ error: "Paziente senza medico assegnato" });
                return;
            }
            yield (0, db_1.withTransaction)((transaction) => __awaiter(this, void 0, void 0, function* () {
                // Un solo paziente in visita per medico: il precedente viene
                // marcato completato nello stesso commit.
                yield (0, db_1.txQuery)(transaction, `UPDATE dbo.patients
                SET status = 'completato',
                    completed_at = SYSUTCDATETIME(),
                    medistudio_event = NULL,
                    updated_at = SYSUTCDATETIME()
              WHERE assigned_doctor_id = @doctor_id
                AND status = 'in_visita'
                AND id <> @id`, { doctor_id: doctorId, id });
                yield (0, db_1.txQuery)(transaction, `UPDATE dbo.patients
                SET status = 'in_visita',
                    completed_at = NULL,
                    updated_at = SYSUTCDATETIME()
              WHERE id = @id`, { id });
            }));
            res.json({ id, status: "in_visita" });
        }
        catch (err) {
            console.error("[PATIENTS] Errore in PUT /patients/:id/call:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore del server" });
        }
    }));
    // Riassegna il medico di un paziente in attesa o in visita
    router.put("/:id/doctor", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const id = String(req.params.id);
        if (!(0, dates_1.isUuid)(id)) {
            res.status(404).json({ error: "Paziente non trovato" });
            return;
        }
        const parsed = zod_1.z
            .object({ doctor_id: zod_1.z.string().trim().min(1).max(50) })
            .strict()
            .safeParse(req.body);
        if (!parsed.success || !(0, dates_1.isUuid)(parsed.data.doctor_id)) {
            res.status(400).json({ error: "Medico non valido" });
            return;
        }
        try {
            const patient = yield (0, db_1.queryOne)(`SELECT status FROM dbo.patients WHERE id = @id`, { id });
            if (!patient) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            if (patient.status !== "prenotato" &&
                patient.status !== "in_attesa" &&
                patient.status !== "in_visita") {
                res.status(409).json({
                    error: "Riassegnazione consentita solo per pazienti in coda o prenotati",
                });
                return;
            }
            const doctor = yield (0, db_1.queryOne)(`SELECT id, name, active FROM dbo.doctors WHERE id = @id`, { id: parsed.data.doctor_id });
            if (!doctor || !doctor.active) {
                res.status(409).json({ error: "Il medico non è attivo" });
                return;
            }
            if (patient.status === "in_visita") {
                const busy = yield (0, db_1.queryOne)(`SELECT TOP (1) id FROM dbo.patients
              WHERE assigned_doctor_id = @doctor_id
                AND status = 'in_visita'
                AND id <> @id`, { doctor_id: doctor.id, id });
                if (busy) {
                    res.status(409).json({
                        error: "Il medico ha già un paziente in visita",
                    });
                    return;
                }
            }
            yield (0, db_1.query)(`UPDATE dbo.patients
              SET assigned_doctor_id = @doctor_id,
                  assigned_doctor_name = @doctor_name,
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`, { id, doctor_id: doctor.id, doctor_name: doctor.name });
            res.json({
                id,
                assigned_doctor_id: doctor.id,
                assigned_doctor_name: doctor.name,
            });
        }
        catch (err) {
            console.error("[PATIENTS] Errore riassegnazione medico:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore del server" });
        }
    }));
    // Segnala arrivo: da "prenotato" → "in_attesa" (aggiunge assigned_doctor_id)
    router.put("/:id/arrive", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a, _b, _c;
        const id = String(req.params.id);
        if (!(0, dates_1.isUuid)(id)) {
            res.status(404).json({ error: "Paziente non trovato" });
            return;
        }
        try {
            const patient = yield (0, db_1.queryOne)(`SELECT assigned_doctor_name, medistudio_doctor_id
             FROM dbo.patients WHERE id = @id`, { id });
            if (!patient) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            const doctorName = patient.assigned_doctor_name;
            if (!doctorName) {
                res.status(400).json({
                    error: "Nessun medico assegnato al paziente",
                });
                return;
            }
            const doctor = yield (0, db_1.queryOne)(`SELECT TOP (1) id
             FROM dbo.doctors
            WHERE active = 1
              AND ((@medistudio_doctor_id IS NOT NULL
                    AND medistudio_doctor_id = @medistudio_doctor_id)
                OR name = @name)
            ORDER BY CASE WHEN @medistudio_doctor_id IS NOT NULL
                           AND medistudio_doctor_id = @medistudio_doctor_id
                          THEN 0 ELSE 1 END`, {
                name: doctorName,
                medistudio_doctor_id: (_a = patient.medistudio_doctor_id) !== null && _a !== void 0 ? _a : null,
            });
            if (!doctor) {
                res.status(400).json({
                    error: "Il medico assegnato non è attualmente attivo",
                });
                return;
            }
            yield (0, db_1.withTransaction)((transaction) => __awaiter(this, void 0, void 0, function* () {
                var _a, _b;
                const rows = yield (0, db_1.txQuery)(transaction, `SELECT assigned_number
               FROM dbo.patients WITH (UPDLOCK, ROWLOCK)
              WHERE id = @id`, { id });
                let assignedNumber = (_b = (_a = rows[0]) === null || _a === void 0 ? void 0 : _a.assigned_number) !== null && _b !== void 0 ? _b : null;
                if (assignedNumber === null) {
                    const seq = yield (0, db_1.txQuery)(transaction, `SELECT NEXT VALUE FOR dbo.PatientNumberSeq AS n`);
                    assignedNumber = seq[0].n;
                }
                yield (0, db_1.txQuery)(transaction, `UPDATE dbo.patients
                SET status = 'in_attesa',
                    assigned_doctor_id = @doctor_id,
                    assigned_number = @assigned_number,
                    updated_at = SYSUTCDATETIME()
              WHERE id = @id`, { id, doctor_id: doctor.id, assigned_number: assignedNumber });
            }));
            res.status(200).json({
                id,
                status: "in_attesa",
                assigned_doctor_id: doctor.id,
                assigned_number: (_c = (_b = (yield (0, db_1.queryOne)(`SELECT assigned_number FROM dbo.patients WHERE id = @id`, { id }))) === null || _b === void 0 ? void 0 : _b.assigned_number) !== null && _c !== void 0 ? _c : null,
            });
        }
        catch (err) {
            console.error("[PATIENTS] Errore segnalazione arrivo:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Impossibile aggiornare lo status" });
        }
    }));
    // Ottenere i pazienti di un determinato medico
    router.get("/doctor/:doctorId", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const doctorId = String(req.params.doctorId);
        // ID non valido: nessun medico, stessa risposta "vuota" di Firestore.
        if (!(0, dates_1.isUuid)(doctorId)) {
            res.json({ current: null, next: null });
            return;
        }
        try {
            const currentRows = yield (0, db_1.query)(`SELECT TOP (1) * FROM dbo.patients
            WHERE assigned_doctor_id = @doctor_id
              AND status = 'in_visita'`, { doctor_id: doctorId });
            const nextRows = yield (0, db_1.query)(`SELECT TOP (1) * FROM dbo.patients
            WHERE assigned_doctor_id = @doctor_id
              AND status = 'in_attesa'
            ORDER BY appointment_time ASC`, { doctor_id: doctorId });
            res.json({
                current: currentRows.length > 0 ? (0, rows_1.mapPatient)(currentRows[0]) : null,
                next: nextRows.length > 0 ? (0, rows_1.mapPatient)(nextRows[0]) : null,
            });
        }
        catch (err) {
            console.error("[PATIENTS] Errore nel recupero pazienti:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore del server" });
        }
    }));
    // Manteniamo la route /study/:studyId per retrocompatibilità, ma deprecata
    router.get("/study/:studyId", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (_req, res) => __awaiter(this, void 0, void 0, function* () {
        res
            .status(410)
            .json({ error: "Route deprecata. Usare /doctor/:doctorId" });
    }));
    // Modificare un paziente (solo campi whitelisted)
    router.put("/:id", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = updatePatientSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: "Dati paziente non validi" });
            return;
        }
        if (Object.keys(parsed.data).length === 0) {
            res.status(400).json({ error: "Nessun campo da aggiornare" });
            return;
        }
        const id = String(req.params.id);
        if (!(0, dates_1.isUuid)(id)) {
            res.status(404).json({ error: "Paziente non trovato" });
            return;
        }
        try {
            const data = parsed.data;
            const sets = [];
            const params = { id };
            if (data.full_name !== undefined) {
                sets.push("full_name = @full_name");
                params.full_name = data.full_name;
            }
            if (data.assigned_doctor_name !== undefined) {
                // Come in Firestore il nome non riassegna assigned_doctor_id:
                // la riassegnazione avviene alla segnalazione di arrivo.
                sets.push("assigned_doctor_name = @assigned_doctor_name");
                params.assigned_doctor_name = data.assigned_doctor_name;
            }
            if (data.appointment_time !== undefined) {
                sets.push("appointment_time = @appointment_time");
                params.appointment_time = (0, dates_1.normalizeAppointmentTime)(data.appointment_time);
            }
            if (data.phone !== undefined) {
                sets.push("phone = @phone");
                params.phone = data.phone.length > 0 ? data.phone : null;
            }
            sets.push("updated_at = SYSUTCDATETIME()");
            const updated = yield (0, db_1.query)(`UPDATE dbo.patients
              SET ${sets.join(", ")}
            OUTPUT INSERTED.id
            WHERE id = @id`, params);
            if (updated.length === 0) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            res.json({ message: "Paziente aggiornato con successo" });
        }
        catch (err) {
            console.error("[PATIENTS] Errore aggiornamento paziente:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Archiviare un paziente
    router.put("/:id/archive", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const id = String(req.params.id);
        if (!(0, dates_1.isUuid)(id)) {
            res.status(404).json({ error: "Paziente non trovato" });
            return;
        }
        try {
            const patient = yield (0, db_1.queryOne)(`SELECT assigned_doctor_name, assigned_doctor_id
             FROM dbo.patients
            WHERE id = @id`, { id });
            if (!patient) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            let doctorName = patient.assigned_doctor_name || "N/A";
            if ((!doctorName || doctorName === "N/A") &&
                patient.assigned_doctor_id) {
                const doctor = yield (0, db_1.queryOne)(`SELECT name FROM dbo.doctors WHERE id = @id`, { id: patient.assigned_doctor_id });
                if (doctor) {
                    doctorName = doctor.name;
                }
            }
            yield (0, db_1.query)(`UPDATE dbo.patients
              SET status = 'in_archivio',
                  last_visit_date = @last_visit_date,
                  assigned_doctor_name = @doctor_name,
                  medistudio_event = NULL,
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`, {
                id,
                last_visit_date: (0, dates_1.todayInRome)(),
                doctor_name: doctorName,
            });
            res.json({ message: "Paziente archiviato con successo" });
        }
        catch (err) {
            console.error("[PATIENTS] Errore archiviazione paziente:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Rimuovere un paziente dalla lista
    router.delete("/:id", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const id = String(req.params.id);
        // Firestore cancellava senza errore anche un documento inesistente:
        // manteniamo la stessa semantica idempotente.
        if (!(0, dates_1.isUuid)(id)) {
            res.json({ message: "Paziente rimosso" });
            return;
        }
        try {
            yield (0, db_1.query)(`DELETE FROM dbo.patients WHERE id = @id`, { id });
            res.json({ message: "Paziente rimosso" });
        }
        catch (err) {
            console.error("[PATIENTS] Errore rimozione paziente:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    return router;
}
