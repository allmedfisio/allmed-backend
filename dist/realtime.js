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
exports.getPatientsSnapshot = getPatientsSnapshot;
exports.getDoctorsSnapshot = getDoctorsSnapshot;
exports.canSeeLastPatient = canSeeLastPatient;
exports.getSalaSnapshot = getSalaSnapshot;
exports.normalizeStudyKey = normalizeStudyKey;
exports.getStudioSnapshot = getStudioSnapshot;
exports.initRealtime = initRealtime;
exports.stopRealtime = stopRealtime;
const db_1 = require("./db");
const rows_1 = require("./lib/rows");
/**
 * Realtime su SQL Server.
 *
 * Firestore spingeva le modifiche; SQL no. Qui un polling leggero
 * (default 2 s) confronta lo snapshot precedente e emette solo i diff,
 * mantenendo gli stessi eventi Socket.IO del frontend:
 *   patientsSnapshot / patientChanged / patientRemoved
 *   doctorsSnapshot / salaSnapshot / studioSnapshot
 *
 * Le route scrivono direttamente su SQL; il poll successivo propaga.
 */
let patients = [];
let doctors = [];
let patientsInitialSnapshotHandled = false;
let doctorsInitialSnapshotHandled = false;
let pollTimer = null;
let polling = false;
let lastPollErrorLog = 0;
const ACTIVE_STATUSES = ["in_attesa", "in_visita"];
function getPatientsSnapshot() {
    return patients;
}
/**
 * Snapshot medici inviato ai client: solo i campi necessari alla UI.
 * `last_patient` è un nome di paziente: viaggia unicamente verso admin e
 * segreteria, che lo mostrano nella schermata operativa.
 */
function getDoctorsSnapshot(includeLastPatient = false) {
    return doctors.map((doctor) => {
        var _a;
        const base = {
            id: doctor.id,
            name: doctor.name,
            study: doctor.study,
            manual: doctor.manual,
        };
        if (!includeLastPatient) {
            return base;
        }
        return Object.assign(Object.assign({}, base), { last_patient: (_a = doctor.last_patient) !== null && _a !== void 0 ? _a : null });
    });
}
/** Ruoli che possono vedere il nome dell'ultimo paziente chiamato. */
function canSeeLastPatient(role) {
    return role === "admin" || role === "segreteria";
}
/** Payload minimo per la sala d'attesa: nessun nome, telefono o altro dato personale. */
function getSalaSnapshot() {
    return patients
        .filter((patient) => ACTIVE_STATUSES.includes(patient.status))
        .map((patient) => {
        var _a, _b, _c;
        return ({
            id: patient.id,
            assigned_number: (_a = patient.assigned_number) !== null && _a !== void 0 ? _a : null,
            assigned_doctor_id: (_b = patient.assigned_doctor_id) !== null && _b !== void 0 ? _b : null,
            status: patient.status,
            appointment_time: (_c = patient.appointment_time) !== null && _c !== void 0 ? _c : null,
        });
    });
}
/** "Studio 3" -> "3": chiave stabile per le stanze Socket.IO. */
function normalizeStudyKey(value) {
    return String(value !== null && value !== void 0 ? value : "")
        .replace(/^Studio\s*/i, "")
        .trim();
}
/** Payload di uno studio: solo i pazienti attivi dei medici di quello studio. */
function getStudioSnapshot(study) {
    const key = normalizeStudyKey(study);
    const doctorIds = new Set(doctors
        .filter((doctor) => normalizeStudyKey(doctor.study) === key)
        .map((doctor) => doctor.id));
    return patients
        .filter((patient) => patient.assigned_doctor_id &&
        doctorIds.has(patient.assigned_doctor_id) &&
        ACTIVE_STATUSES.includes(patient.status))
        .map((patient) => {
        var _a, _b, _c, _d;
        return ({
            id: patient.id,
            full_name: patient.full_name,
            assigned_number: (_a = patient.assigned_number) !== null && _a !== void 0 ? _a : null,
            assigned_doctor_id: patient.assigned_doctor_id,
            status: patient.status,
            appointment_time: (_b = patient.appointment_time) !== null && _b !== void 0 ? _b : null,
            service: (_c = patient.service) !== null && _c !== void 0 ? _c : null,
            notes: (_d = patient.notes) !== null && _d !== void 0 ? _d : null,
        });
    });
}
function publishStudioSnapshots(io) {
    const studies = new Set(doctors.map((doctor) => normalizeStudyKey(doctor.study)));
    studies.forEach((study) => {
        if (!study)
            return;
        io.to(`studio-${study}`).emit("studioSnapshot", getStudioSnapshot(study));
    });
}
function publishSalaSnapshot(io) {
    io.to("sala-attesa").emit("salaSnapshot", getSalaSnapshot());
}
/**
 * `doctorsSnapshot` è per-socket: il payload completo (con `last_patient`)
 * va solo ad admin e segreteria, gli altri ruoli ricevono la versione minima.
 */
function publishDoctorsSnapshot(io) {
    io.sockets.sockets.forEach((socket) => {
        var _a, _b;
        const role = String((_b = (_a = socket.data) === null || _a === void 0 ? void 0 : _a.role) !== null && _b !== void 0 ? _b : "");
        socket.emit("doctorsSnapshot", getDoctorsSnapshot(canSeeLastPatient(role)));
    });
}
function sameJson(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}
function pollDoctors(io) {
    return __awaiter(this, void 0, void 0, function* () {
        const rows = yield (0, db_1.query)(`SELECT d.id, d.name, d.study, d.last_patient, d.manual
       FROM dbo.doctors d
       LEFT JOIN dbo.medistudio_doctors m
         ON m.medistudio_doctor_id = d.medistudio_doctor_id
      WHERE (d.medistudio_doctor_id IS NULL
             OR (m.obsoleto = 0 AND m.nascosto_agenda = 0))
        AND d.active = 1
      ORDER BY d.created_at ASC, d.id ASC`);
        const next = rows.map(rows_1.mapDoctor);
        const previousById = new Map(doctors.map((doctor) => [doctor.id, doctor]));
        const nextById = new Map(next.map((doctor) => [doctor.id, doctor]));
        let changed = !doctorsInitialSnapshotHandled;
        for (const doctor of next) {
            const previous = previousById.get(doctor.id);
            if (!previous || !sameJson(previous, doctor)) {
                changed = true;
                break;
            }
        }
        if (!changed && previousById.size !== nextById.size) {
            changed = true;
        }
        doctors = next;
        doctorsInitialSnapshotHandled = true;
        if (changed) {
            publishDoctorsSnapshot(io);
            publishSalaSnapshot(io);
            publishStudioSnapshots(io);
        }
    });
}
function pollPatients(io) {
    return __awaiter(this, void 0, void 0, function* () {
        const rows = yield (0, db_1.query)(`SELECT id, assigned_number, full_name, appointment_time, appointment_end,
            status, assigned_doctor_name, assigned_doctor_id, phone,
            last_visit_date, tax_code, birth_date, service, study, notes,
            sms_optout, is_provisional, is_reminder,
            medistudio_appointment_id, medistudio_patient_id,
            medistudio_doctor_id, medistudio_status, medistudio_event,
            whatsapp_sent_at, updated_at
       FROM dbo.patients
      ORDER BY assigned_number ASC, appointment_time ASC`);
        const next = rows.map(rows_1.mapPatient);
        const isInitialSnapshot = !patientsInitialSnapshotHandled;
        let changed = isInitialSnapshot;
        if (isInitialSnapshot) {
            patientsInitialSnapshotHandled = true;
            io.to("segreteria").emit("patientsSnapshot", next);
        }
        else {
            const previousById = new Map(patients.map((patient) => [patient.id, patient]));
            for (const patient of next) {
                const previous = previousById.get(patient.id);
                if (!previous || !sameJson(previous, patient)) {
                    changed = true;
                    io.to("segreteria").emit("patientChanged", patient);
                }
            }
            const nextIds = new Set(next.map((patient) => patient.id));
            for (const previous of patients) {
                if (!nextIds.has(previous.id)) {
                    changed = true;
                    io.to("segreteria").emit("patientRemoved", { id: previous.id });
                }
            }
        }
        patients = next;
        if (changed) {
            publishSalaSnapshot(io);
            publishStudioSnapshots(io);
        }
    });
}
/**
 * Avvia il polling. Il primo ciclo parte subito, così i client che si
 * collegano trovano gli snapshot già popolati.
 */
function initRealtime(io) {
    const intervalMs = Number(process.env.REALTIME_POLL_MS) || 2000;
    const tick = () => __awaiter(this, void 0, void 0, function* () {
        if (polling)
            return;
        polling = true;
        try {
            yield pollDoctors(io);
            yield pollPatients(io);
        }
        catch (err) {
            // Se SQL Server non è raggiungibile non intasiamo i log ogni 2 s.
            const now = Date.now();
            if (now - lastPollErrorLog > 60000) {
                lastPollErrorLog = now;
                console.error("[REALTIME] Errore polling:", (err === null || err === void 0 ? void 0 : err.message) || err);
            }
        }
        finally {
            polling = false;
        }
    });
    void tick();
    pollTimer = setInterval(tick, intervalMs);
    console.log(`[REALTIME] Polling SQL ogni ${intervalMs} ms`);
}
/** Ferma il polling (shutdown). */
function stopRealtime() {
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
}
