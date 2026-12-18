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
exports.deactivateDoctorsForClosing = deactivateDoctorsForClosing;
exports.closeStaleVisits = closeStaleVisits;
exports.runDayRollover = runDayRollover;
exports.startDayRollover = startDayRollover;
exports.stopDayRollover = stopDayRollover;
const db_1 = require("./db");
const dates_1 = require("./lib/dates");
/**
 * Chiusura automatica di fine giornata (la clinica chiude alle 20:00).
 *
 * Alle 20:15 (Europe/Rome):
 * - i medici ancora attivi vengono disattivati (il sync li riattiverà il
 *   giorno dopo in base ai turni; la rimozione manuale resta solo un override
 *   per un'assenza durante la giornata);
 * - i pazienti ancora `in_visita` vengono portati a `completato`, così
 *   l'ultimo paziente chiamato dal medico non resta bloccato e compare in
 *   "Visite completate". Lo scheduler WhatsApp alle 20:15 invia l'ultimo
 *   blocco di messaggi, senza i 10 minuti di attesa.
 *
 * Prima delle 20:15 il job chiude comunque eventuali `in_visita` rimasti da
 * giorni precedenti (es. dopo un riavvio o un errore).
 */
const POLL_MS = 30000;
let timer = null;
let running = false;
function deactivateDoctorsForClosing() {
    return __awaiter(this, arguments, void 0, function* (now = new Date()) {
        if (!(0, dates_1.isClosingTimeReached)(now))
            return 0;
        const rows = yield (0, db_1.query)(`UPDATE dbo.doctors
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
    return __awaiter(this, arguments, void 0, function* (now = new Date()) {
        const today = (0, dates_1.todayInRome)(now);
        const afterClose = (0, dates_1.isClosingTimeReached)(now);
        const rows = yield (0, db_1.query)(afterClose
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
            console.log(`[DAY-ROLLOVER] Chiusi ${rows.length} pazienti rimasti in visita${afterClose ? " (chiusura giornata)" : " da un giorno precedente"}`);
        }
        // "Paziente in visita" in segreteria legge doctors.last_patient: se il
        // medico non ha più nessun paziente in visita, il nome va azzerato.
        yield (0, db_1.query)(`UPDATE d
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
/** Esegue entrambe le operazioni di chiusura giornata. */
function runDayRollover() {
    return __awaiter(this, arguments, void 0, function* (now = new Date()) {
        yield deactivateDoctorsForClosing(now);
        yield closeStaleVisits(now);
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
    console.log("[DAY-ROLLOVER] Avviato: disattivazione medici e chiusura visite alle 20:15 Europe/Rome");
}
function stopDayRollover() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}
