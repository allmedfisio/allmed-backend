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
exports.isSamePatientForNextAppointment = isSamePatientForNextAppointment;
exports.splitCompletedByNextAppointment = splitCompletedByNextAppointment;
exports.deactivateDoctorsForClosing = deactivateDoctorsForClosing;
exports.closeStaleVisits = closeStaleVisits;
exports.cleanupCompletedPatients = cleanupCompletedPatients;
exports.runDayRollover = runDayRollover;
exports.startDayRollover = startDayRollover;
exports.stopDayRollover = stopDayRollover;
const db_1 = require("./db");
const dates_1 = require("./lib/dates");
/**
 * Chiusura automatica di fine giornata (la clinica chiude alle 20:00).
 *
 * Alle 19:50 (Europe/Rome):
 * - i medici ancora attivi vengono disattivati (il sync li riattiverà il
 *   giorno dopo in base ai turni; la rimozione manuale resta solo un override
 *   per un'assenza durante la giornata);
 * - i pazienti ancora `in_visita` vengono portati a `completato`, così
 *   l'ultimo paziente chiamato dal medico non resta bloccato e compare in
 *   "Visite completate". Lo scheduler WhatsApp invia la recensione 10 minuti
 *   dopo `completed_at`, quindi intorno alle 20:00, mentre il telefono è ancora
 *   acceso (alle 20:15 potrebbe essere già spento).
 *
 * Alle 20:15 (Europe/Rome):
 * - i pazienti `completato` vengono tolti da "Visite completate":
 *   - se il paziente ha ancora un prossimo appuntamento (altra riga futura in
 *     `dbo.patients`) vengono eliminati, come il cestino manuale;
 *   - se non ha prossimi appuntamenti vengono archiviati (`in_archivio`,
 *     `last_visit_date = oggi`), come il pulsante del follow-up.
 *
 * Prima delle 19:50 il job chiude comunque eventuali `in_visita` rimasti da
 * giorni precedenti (es. dopo un riavvio o un errore).
 */
const POLL_MS = 30000;
let timer = null;
let running = false;
function normalizeMatchName(value) {
    if (!value)
        return "";
    return value
        .replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}
function normalizeMatchCf(value) {
    if (!value)
        return "";
    return value.replace(/\s+/g, "").toUpperCase();
}
/** Stesso paziente tra una visita completata e un futuro appuntamento. */
function isSamePatientForNextAppointment(completed, future) {
    if (completed.medistudio_patient_id != null &&
        future.medistudio_patient_id != null) {
        return completed.medistudio_patient_id === future.medistudio_patient_id;
    }
    const completedCf = normalizeMatchCf(completed.tax_code);
    const futureCf = normalizeMatchCf(future.tax_code);
    if (completedCf && futureCf) {
        return completedCf === futureCf;
    }
    const completedName = normalizeMatchName(completed.full_name);
    const futureName = normalizeMatchName(future.full_name);
    return completedName.length > 0 && completedName === futureName;
}
/**
 * Ripartisce i pazienti completati: chi ha un prossimo appuntamento va
 * eliminato, chi non ne ha va archiviato per il follow-up.
 */
function splitCompletedByNextAppointment(completed, futureAppointments) {
    const toDelete = [];
    const toArchive = [];
    for (const patient of completed) {
        const hasNextAppointment = futureAppointments.some((future) => future.id !== patient.id &&
            isSamePatientForNextAppointment(patient, future));
        if (hasNextAppointment) {
            toDelete.push(patient);
        }
        else {
            toArchive.push(patient);
        }
    }
    return { toDelete, toArchive };
}
function deactivateDoctorsForClosing() {
    return __awaiter(this, arguments, void 0, function* (now = new Date(), run = db_1.query) {
        if (!(0, dates_1.isDoctorsClosingTimeReached)(now))
            return 0;
        const rows = yield run(`UPDATE dbo.doctors
        SET active = 0,
            last_patient = NULL,
            updated_at = SYSUTCDATETIME()
      OUTPUT INSERTED.id
      WHERE active = 1`);
        if (rows.length > 0) {
            console.log(`[DAY-ROLLOVER] Disattivati ${rows.length} medici (chiusura giornata)`);
        }
        return rows.length;
    });
}
function closeStaleVisits() {
    return __awaiter(this, arguments, void 0, function* (now = new Date(), run = db_1.query) {
        const today = (0, dates_1.todayInRome)(now);
        const afterDoctorsClose = (0, dates_1.isDoctorsClosingTimeReached)(now);
        const rows = yield run(afterDoctorsClose
            ? `UPDATE dbo.patients
            SET status = 'completato',
                completed_at = SYSUTCDATETIME(),
                medistudio_event = NULL,
                updated_at = SYSUTCDATETIME()
          OUTPUT INSERTED.id
          WHERE status = 'in_visita'
            AND (appointment_time IS NULL
                 OR CAST(appointment_time AS date) <= @today)`
            : `UPDATE dbo.patients
            SET status = 'completato',
                completed_at = SYSUTCDATETIME(),
                medistudio_event = NULL,
                updated_at = SYSUTCDATETIME()
          OUTPUT INSERTED.id
          WHERE status = 'in_visita'
            AND (appointment_time IS NULL
                 OR CAST(appointment_time AS date) < @today)`, { today });
        if (rows.length > 0) {
            console.log(`[DAY-ROLLOVER] Chiusi ${rows.length} pazienti rimasti in visita${afterDoctorsClose
                ? " (chiusura giornata)"
                : " da un giorno precedente"}`);
        }
        // "Paziente in visita" in segreteria legge doctors.last_patient: se il
        // medico non ha più nessun paziente in visita, il nome va azzerato.
        yield run(`UPDATE d
        SET d.last_patient = NULL,
            d.updated_at = SYSUTCDATETIME()
       FROM dbo.doctors d
      WHERE d.last_patient IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
            FROM dbo.patients p
           WHERE p.assigned_doctor_id = d.id
             AND p.status = 'in_visita'
        )`);
        return rows.length;
    });
}
/**
 * Alle 20:15 svuota "Visite completate": elimina chi ha un prossimo
 * appuntamento, archivia per il follow-up chi non ne ha.
 */
function cleanupCompletedPatients() {
    return __awaiter(this, arguments, void 0, function* (now = new Date(), run = db_1.query) {
        if (!(0, dates_1.isCompletedCleanupTimeReached)(now)) {
            return { deleted: 0, archived: 0 };
        }
        const today = (0, dates_1.todayInRome)(now);
        const completed = yield run(`SELECT p.id, p.full_name, p.tax_code, p.medistudio_patient_id,
            p.assigned_doctor_name, d.name AS doctor_name
       FROM dbo.patients p
       LEFT JOIN dbo.doctors d ON d.id = p.assigned_doctor_id
      WHERE p.status = 'completato'`);
        if (completed.length === 0) {
            return { deleted: 0, archived: 0 };
        }
        const futureAppointments = yield run(`SELECT id, full_name, tax_code, medistudio_patient_id
       FROM dbo.patients
      WHERE status IN ('prenotato', 'in_attesa', 'in_visita')
        AND is_reminder = 0
        AND appointment_time IS NOT NULL
        AND CAST(appointment_time AS date) > @today`, { today });
        const { toDelete, toArchive } = splitCompletedByNextAppointment(completed, futureAppointments);
        for (const patient of toDelete) {
            yield run(`DELETE FROM dbo.patients
        WHERE id = @id
          AND status = 'completato'`, { id: patient.id });
        }
        for (const patient of toArchive) {
            let doctorName = patient.assigned_doctor_name || "N/A";
            if ((!doctorName || doctorName === "N/A") && patient.doctor_name) {
                doctorName = patient.doctor_name;
            }
            yield run(`UPDATE dbo.patients
          SET status = 'in_archivio',
              last_visit_date = @last_visit_date,
              assigned_doctor_name = @doctor_name,
              medistudio_event = NULL,
              updated_at = SYSUTCDATETIME()
        WHERE id = @id
          AND status = 'completato'`, {
                id: patient.id,
                last_visit_date: today,
                doctor_name: doctorName,
            });
        }
        if (toDelete.length > 0 || toArchive.length > 0) {
            console.log(`[DAY-ROLLOVER] Completati: ${toDelete.length} eliminati (prossimo appuntamento), ${toArchive.length} archiviati per follow-up`);
        }
        return { deleted: toDelete.length, archived: toArchive.length };
    });
}
/** Esegue le operazioni di chiusura giornata previste dall'orario corrente. */
function runDayRollover() {
    return __awaiter(this, arguments, void 0, function* (now = new Date(), run = db_1.query) {
        yield deactivateDoctorsForClosing(now, run);
        yield closeStaleVisits(now, run);
        yield cleanupCompletedPatients(now, run);
    });
}
function tick() {
    return __awaiter(this, void 0, void 0, function* () {
        if (running)
            return;
        running = true;
        try {
            yield runDayRollover();
        }
        catch (err) {
            console.error("[DAY-ROLLOVER] Errore:", (err === null || err === void 0 ? void 0 : err.message) || err);
        }
        finally {
            running = false;
        }
    });
}
function startDayRollover() {
    if (timer)
        return;
    timer = setInterval(() => void tick(), POLL_MS);
    void tick();
    console.log("[DAY-ROLLOVER] Avviato: medici disattivati e visite chiuse alle 19:50, pulizia completati alle 20:15 Europe/Rome");
}
function stopDayRollover() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}
