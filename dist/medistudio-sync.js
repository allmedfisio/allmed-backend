"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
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
require("dotenv/config");
const sql = __importStar(require("mssql"));
const db_1 = require("./db");
const dates_1 = require("./lib/dates");
/**
 * Sync agenda Medistudio -> dbo.patients.
 *
 * - Legge stMedicoDB in sola lettura (stmedico_ro).
 * - Finestra: oggi -> +MEDISTUDIO_SYNC_DAYS giorni (default 7).
 * - Chiave: Appointments.UniqueID -> patients.medistudio_appointment_id.
 * - Crea solo pazienti `prenotato`; non tocca mai lo stato operativo.
 * - Numero di coda: NON assegnato qui; lo assegna l'arrivo.
 * - Riconciliazione iniziale: CF+orario oppure nome normalizzato+orario.
 * - sync_seen: un appuntamento già visto e poi cancellato non viene reimportato.
 *
 * Uso:
 *   node dist/medistudio-sync.js            # dry-run
 *   node dist/medistudio-sync.js --apply    # scrive
 *   node dist/medistudio-sync.js --apply --loop
 */
const MEDISTUDIO = {
    server: process.env.MEDISTUDIO_SERVER || "100.86.232.104",
    port: Number(process.env.MEDISTUDIO_PORT || 50484),
    database: process.env.MEDISTUDIO_DB || "stMedicoDB",
    user: process.env.MEDISTUDIO_USER || "stmedico_ro",
    password: process.env.MEDISTUDIO_PASSWORD || "",
    options: { encrypt: false, trustServerCertificate: true },
    connectionTimeout: 15000,
    requestTimeout: 60000,
};
const WINDOW_DAYS = Number(process.env.MEDISTUDIO_SYNC_DAYS || 7);
const INTERVAL_MS = Number(process.env.MEDISTUDIO_SYNC_INTERVAL_MS || 5 * 60 * 1000);
const APPLY = process.argv.includes("--apply");
const LOOP = process.argv.includes("--loop");
function addDays(isoDate, days) {
    const d = new Date(`${isoDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}
const FROM = (0, dates_1.todayInRome)();
const TO = addDays(FROM, WINDOW_DAYS);
/* ── Helper (derivati dal POC) ─────────────────────────────── */
const NON_NAME = /\b(chiusura|chiuso|ferie|pausa|festa|festivo|riunione|corso|formazione|manutenzione|vacanza|assenza|assente|permesso|inventario|magazzino|visita|controllo|seduta|appuntamento|occupato|blocc\w*|no dott\w*)\b/i;
function clean(value) {
    if (value === null || value === undefined)
        return null;
    const s = String(value).trim();
    return s.length ? s : null;
}
function cleanSubject(subject) {
    const s = String(subject || "")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^\*+\s*/, "");
    return s || "(senza nome)";
}
function cleanManualName(subject) {
    let s = cleanSubject(subject);
    s = s.replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "");
    s = s.replace(/(^|[\s'’])([a-zà-öø-ÿ]+)/g, (_, sep, word) => sep + word.charAt(0).toUpperCase() + word.slice(1));
    return s;
}
function looksLikeName(subject) {
    const s = String(subject || "").replace(/\s+/g, " ").trim();
    if (s.startsWith("*"))
        return false;
    if (s.length < 2)
        return false;
    if (!/[a-zà-öø-ÿ]/i.test(s))
        return false;
    if (NON_NAME.test(s))
        return false;
    return true;
}
function wallClock(value) {
    if (!value)
        return null;
    try {
        return new Date(value).toISOString().slice(0, 19);
    }
    catch (_a) {
        return null;
    }
}
function wallDate(value) {
    if (!value)
        return null;
    try {
        return new Date(value).toISOString().slice(0, 10);
    }
    catch (_a) {
        return null;
    }
}
function normalizeName(value) {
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
function normalizeCf(value) {
    if (!value)
        return "";
    return value.replace(/\s+/g, "").toUpperCase();
}
/* ── Query Medistudio ──────────────────────────────────────── */
const QUERY = `
SELECT
    a.UniqueID,
    a.StartDate,
    a.EndDate,
    a.Status,
    a.Subject,
    a.idPaziente,
    a.idPrestazione,
    a.studioUtilizzato,
    a.noteSegreteria,
    p.cognome,
    p.nome,
    p.codfiscale,
    p.nascitaData,
    p.cellulare,
    p.CellulareNorm,
    p.diniegoSMS,
    m.id            AS medicoId,
    m.titolo        AS medicoTitolo,
    m.cognome       AS medicoCognome,
    m.nome          AS medicoNome,
    m.studioUtilizzato AS medicoStudio,
    t.prestazione,
    t.divisione
FROM dbo.Appointments a
LEFT JOIN dbo.Pazienti p        ON p.id = a.idPaziente
LEFT JOIN dbo.medici m          ON m.id = a.ResourceID
LEFT JOIN dbo.T_tariffario t    ON t.id = a.idPrestazione
WHERE a.StartDate >= CONVERT(datetime, @from)
  AND a.StartDate <  DATEADD(day, 1, CONVERT(datetime, @to))
ORDER BY a.StartDate, a.UniqueID;
`;
function readMedistudio() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!MEDISTUDIO.password) {
            throw new Error("MEDISTUDIO_PASSWORD mancante nel .env");
        }
        const pool = new sql.ConnectionPool(MEDISTUDIO);
        yield pool.connect();
        try {
            const request = pool.request();
            request.input("from", sql.VarChar(10), FROM);
            request.input("to", sql.VarChar(10), TO);
            const result = yield request.query(QUERY);
            return result.recordset;
        }
        finally {
            yield pool.close().catch(() => { });
        }
    });
}
function readMedici() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!MEDISTUDIO.password) {
            throw new Error("MEDISTUDIO_PASSWORD mancante nel .env");
        }
        const pool = new sql.ConnectionPool(MEDISTUDIO);
        yield pool.connect();
        try {
            const result = yield pool.request().query(`
      SELECT id, titolo, cognome, nome, studioUtilizzato,
             obsoleto, NascostoAgenda
        FROM dbo.medici
       ORDER BY cognome, nome
    `);
            return result.recordset;
        }
        finally {
            yield pool.close().catch(() => { });
        }
    });
}
function mediciToRows(medici) {
    return medici
        .map((m) => ({
        id: m.id,
        name: [m.titolo, m.cognome, m.nome]
            .filter(Boolean)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim(),
        study: m.studioUtilizzato,
        obsoleto: m.obsoleto ? 1 : 0,
        nascosto: m.NascostoAgenda ? 1 : 0,
    }))
        .filter((m) => m.name && !/^infermeria\b/i.test(m.name));
}
function syncMedici(medici) {
    return __awaiter(this, void 0, void 0, function* () {
        const rows = mediciToRows(medici);
        if (!APPLY) {
            console.log(`[DRY] medici da sincronizzare: ${rows.length}`);
            return;
        }
        for (const r of rows) {
            yield (0, db_1.query)(`MERGE dbo.medistudio_doctors AS t
       USING (SELECT @id AS medistudio_doctor_id) AS s
          ON t.medistudio_doctor_id = s.medistudio_doctor_id
       WHEN MATCHED THEN UPDATE SET
         name = @name,
         study = @study,
         obsoleto = @obsoleto,
         nascosto_agenda = @nascosto,
         last_synced_at = SYSUTCDATETIME()
       WHEN NOT MATCHED THEN INSERT
         (medistudio_doctor_id, name, study, obsoleto, nascosto_agenda)
         VALUES (@id, @name, @study, @obsoleto, @nascosto);`, {
                id: r.id,
                name: r.name,
                study: r.study,
                obsoleto: r.obsoleto,
                nascosto: r.nascosto,
            });
        }
        if (rows.length) {
            const ids = rows.map((r) => r.id).join(",");
            yield (0, db_1.query)(`DELETE FROM dbo.medistudio_doctors
        WHERE medistudio_doctor_id NOT IN (${ids})`);
        }
        console.log(`[MEDISTUDIO] Medici sincronizzati: ${rows.length}`);
    });
}
function toAllMed(row, provisional, reminder) {
    var _a, _b, _c;
    const registeredName = [clean(row.cognome), clean(row.nome)]
        .filter(Boolean)
        .join(" ");
    const doctorName = [
        clean(row.medicoTitolo),
        clean(row.medicoCognome),
        clean(row.medicoNome),
    ]
        .filter(Boolean)
        .join(" ");
    return {
        full_name: provisional
            ? reminder
                ? cleanSubject(row.Subject)
                : cleanManualName(row.Subject)
            : registeredName || cleanSubject(row.Subject) || "(senza nome)",
        appointment_time: wallClock(row.StartDate),
        appointment_end: wallClock(row.EndDate),
        status: "prenotato",
        assigned_doctor_name: doctorName || null,
        phone: provisional
            ? null
            : clean(row.CellulareNorm) || clean(row.cellulare),
        tax_code: provisional ? null : clean(row.codfiscale),
        birth_date: provisional ? null : wallDate(row.nascitaData),
        service: clean(row.prestazione),
        study: clean(row.studioUtilizzato) || clean(row.medicoStudio),
        notes: clean(row.noteSegreteria),
        sms_optout: provisional ? 0 : row.diniegoSMS ? 1 : 0,
        is_provisional: provisional ? 1 : 0,
        is_reminder: reminder ? 1 : 0,
        medistudio_appointment_id: row.UniqueID,
        medistudio_patient_id: provisional ? null : (_a = row.idPaziente) !== null && _a !== void 0 ? _a : null,
        medistudio_doctor_id: (_b = row.medicoId) !== null && _b !== void 0 ? _b : null,
        medistudio_status: (_c = row.Status) !== null && _c !== void 0 ? _c : null,
    };
}
function loadDoctors() {
    return __awaiter(this, void 0, void 0, function* () {
        return (0, db_1.query)(`SELECT id, name, medistudio_doctor_id FROM dbo.doctors`);
    });
}
function resolveDoctor(doctors, medicoId, medistudioName) {
    if (medicoId !== null) {
        const byId = doctors.find((d) => d.medistudio_doctor_id === medicoId);
        if (byId)
            return { name: byId.name, mapDoctorId: null };
    }
    if (medistudioName) {
        const target = normalizeName(medistudioName);
        const byName = doctors.find((d) => normalizeName(d.name) === target);
        if (byName) {
            const mapDoctorId = byName.medistudio_doctor_id === null && medicoId !== null
                ? byName.id
                : null;
            return { name: byName.name, mapDoctorId };
        }
    }
    return { name: medistudioName, mapDoctorId: null };
}
function mapDoctor(doctorId, medicoId) {
    return __awaiter(this, void 0, void 0, function* () {
        yield (0, db_1.query)(`UPDATE dbo.doctors
        SET medistudio_doctor_id = @medico_id
      WHERE id = @id AND medistudio_doctor_id IS NULL`, { id: doctorId, medico_id: medicoId });
    });
}
/* ── Pazienti ──────────────────────────────────────────────── */
function findExisting(patients, mapped) {
    const time = mapped.appointment_time;
    if (!time)
        return null;
    const candidates = patients.filter((p) => p.medistudio_appointment_id === null &&
        wallClock(p.appointment_time) === time);
    if (candidates.length === 0)
        return null;
    const cf = normalizeCf(mapped.tax_code);
    if (cf) {
        const hit = candidates.find((p) => normalizeCf(p.tax_code) === cf);
        if (hit)
            return hit;
    }
    const name = normalizeName(mapped.full_name);
    if (name) {
        const hit = candidates.find((p) => normalizeName(p.full_name) === name);
        if (hit)
            return hit;
    }
    return null;
}
const INSERT_PATIENT = `
INSERT INTO dbo.patients
  (full_name, appointment_time, appointment_end, status,
   assigned_doctor_name, assigned_doctor_id, phone, last_visit_date,
   tax_code, birth_date, service, study, notes, sms_optout,
   is_provisional, is_reminder, medistudio_appointment_id,
   medistudio_patient_id, medistudio_doctor_id, medistudio_status)
OUTPUT INSERTED.id
VALUES
  (@full_name, @appointment_time, @appointment_end, 'prenotato',
   @assigned_doctor_name, NULL, @phone, NULL,
   @tax_code, @birth_date, @service, @study, @notes, @sms_optout,
   @is_provisional, @is_reminder, @medistudio_appointment_id,
   @medistudio_patient_id, @medistudio_doctor_id, @medistudio_status)`;
const UPDATE_PRENOTATO = `
UPDATE dbo.patients SET
  full_name = @full_name,
  appointment_time = @appointment_time,
  appointment_end = @appointment_end,
  assigned_doctor_name = @assigned_doctor_name,
  phone = COALESCE(@phone, phone),
  tax_code = COALESCE(@tax_code, tax_code),
  birth_date = COALESCE(@birth_date, birth_date),
  service = COALESCE(@service, service),
  study = COALESCE(@study, study),
  notes = COALESCE(@notes, notes),
  sms_optout = @sms_optout,
  is_provisional = @is_provisional,
  is_reminder = @is_reminder,
  medistudio_appointment_id = @medistudio_appointment_id,
  medistudio_patient_id = @medistudio_patient_id,
  medistudio_doctor_id = @medistudio_doctor_id,
  medistudio_status = @medistudio_status,
  updated_at = SYSUTCDATETIME()
WHERE id = @id`;
const UPDATE_ANAG = `
UPDATE dbo.patients SET
  phone = COALESCE(@phone, phone),
  tax_code = COALESCE(@tax_code, tax_code),
  birth_date = COALESCE(@birth_date, birth_date),
  sms_optout = @sms_optout,
  medistudio_appointment_id = @medistudio_appointment_id,
  medistudio_patient_id = @medistudio_patient_id,
  medistudio_doctor_id = @medistudio_doctor_id,
  medistudio_status = @medistudio_status,
  updated_at = SYSUTCDATETIME()
WHERE id = @id`;
const UPDATE_MEDISTUDIO_ONLY = `
UPDATE dbo.patients SET
  medistudio_appointment_id = @medistudio_appointment_id,
  medistudio_patient_id = @medistudio_patient_id,
  medistudio_doctor_id = @medistudio_doctor_id,
  medistudio_status = @medistudio_status
WHERE id = @id`;
function params(mapped, id) {
    const values = {
        full_name: mapped.full_name,
        appointment_time: mapped.appointment_time,
        appointment_end: mapped.appointment_end,
        assigned_doctor_name: mapped.assigned_doctor_name,
        phone: mapped.phone,
        tax_code: mapped.tax_code,
        birth_date: mapped.birth_date,
        service: mapped.service,
        study: mapped.study,
        notes: mapped.notes,
        sms_optout: mapped.sms_optout,
        is_provisional: mapped.is_provisional,
        is_reminder: mapped.is_reminder,
        medistudio_appointment_id: mapped.medistudio_appointment_id,
        medistudio_patient_id: mapped.medistudio_patient_id,
        medistudio_doctor_id: mapped.medistudio_doctor_id,
        medistudio_status: mapped.medistudio_status,
    };
    if (id !== undefined)
        values.id = id;
    return values;
}
function updatePatient(transaction, patient, mapped) {
    return __awaiter(this, void 0, void 0, function* () {
        if (patient.status === "completato" || patient.status === "in_archivio") {
            yield (0, db_1.txQuery)(transaction, UPDATE_MEDISTUDIO_ONLY, params(mapped, patient.id));
            return "skipped";
        }
        const sqlText = patient.status === "prenotato" ? UPDATE_PRENOTATO : UPDATE_ANAG;
        yield (0, db_1.txQuery)(transaction, sqlText, params(mapped, patient.id));
        return "updated";
    });
}
function insertSyncSeen(transaction, appointmentId, patientId) {
    return __awaiter(this, void 0, void 0, function* () {
        yield (0, db_1.txQuery)(transaction, `INSERT INTO dbo.sync_seen (medistudio_appointment_id, patient_id)
     VALUES (@appointment_id, @patient_id)`, { appointment_id: appointmentId, patient_id: patientId });
    });
}
function touchSyncSeen(transaction, appointmentId) {
    return __awaiter(this, void 0, void 0, function* () {
        yield (0, db_1.txQuery)(transaction, `UPDATE dbo.sync_seen
        SET last_synced_at = SYSUTCDATETIME()
      WHERE medistudio_appointment_id = @appointment_id`, { appointment_id: appointmentId });
    });
}
function runOnce() {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        const stats = { read: 0, created: 0, updated: 0, skipped: 0 };
        let logId = null;
        const finishLog = (status, error) => __awaiter(this, void 0, void 0, function* () {
            if (!APPLY || logId === null)
                return;
            const message = error === undefined
                ? null
                : String((error === null || error === void 0 ? void 0 : error.message) || error).slice(0, 2000);
            yield (0, db_1.query)(`UPDATE dbo.sync_log
          SET finished_at = SYSUTCDATETIME(),
              status = @status,
              appointments_read = @read,
              patients_created = @created,
              patients_updated = @updated,
              patients_skipped = @skipped,
              error_message = @error
        WHERE id = @id`, {
                id: logId,
                status,
                read: stats.read,
                created: stats.created,
                updated: stats.updated,
                skipped: stats.skipped,
                error: message,
            }).catch(() => { });
        });
        try {
            if (APPLY) {
                const rows = yield (0, db_1.query)(`INSERT INTO dbo.sync_log (source, status)
         OUTPUT INSERTED.id
         VALUES ('medistudio', 'running')`);
                logId = rows[0].id;
            }
            const appointments = yield readMedistudio();
            stats.read = appointments.length;
            const medici = yield readMedici();
            yield syncMedici(medici);
            const doctors = yield loadDoctors();
            const patients = yield (0, db_1.query)(`SELECT * FROM dbo.patients`);
            const patientById = new Map(patients.map((p) => [String(p.id), p]));
            const seenRows = yield (0, db_1.query)(`SELECT medistudio_appointment_id, patient_id FROM dbo.sync_seen`);
            const seen = new Map(seenRows.map((s) => [s.medistudio_appointment_id, s.patient_id]));
            for (const row of appointments) {
                const hasPatient = row.idPaziente !== null && row.idPaziente !== undefined;
                const reminder = !looksLikeName(row.Subject);
                const mapped = toAllMed(row, !hasPatient, reminder);
                if (!mapped.appointment_time || mapped.medistudio_appointment_id == null) {
                    stats.skipped += 1;
                    continue;
                }
                const doctor = resolveDoctor(doctors, (_a = mapped.medistudio_doctor_id) !== null && _a !== void 0 ? _a : null, mapped.assigned_doctor_name);
                mapped.assigned_doctor_name = doctor.name;
                if (doctor.mapDoctorId && APPLY) {
                    try {
                        yield mapDoctor(doctor.mapDoctorId, mapped.medistudio_doctor_id);
                    }
                    catch (_b) {
                        // Unique index già occupato da un altro medico: si prosegue per nome.
                    }
                }
                try {
                    if (seen.has(mapped.medistudio_appointment_id)) {
                        const patientId = seen.get(mapped.medistudio_appointment_id);
                        if (!patientId) {
                            stats.skipped += 1;
                            if (APPLY) {
                                yield (0, db_1.withTransaction)((tx) => touchSyncSeen(tx, mapped.medistudio_appointment_id));
                            }
                            continue;
                        }
                        const patient = patientById.get(patientId);
                        if (!patient) {
                            stats.skipped += 1;
                            if (APPLY) {
                                yield (0, db_1.withTransaction)((tx) => touchSyncSeen(tx, mapped.medistudio_appointment_id));
                            }
                            continue;
                        }
                        if (!APPLY) {
                            const action = patient.status === "completato" ||
                                patient.status === "in_archivio"
                                ? "skip"
                                : "update";
                            if (action === "skip")
                                stats.skipped += 1;
                            else
                                stats.updated += 1;
                            console.log(`[DRY] ${action} ${mapped.full_name} (${mapped.appointment_time}) [${patient.status}]`);
                            continue;
                        }
                        const result = yield (0, db_1.withTransaction)((tx) => __awaiter(this, void 0, void 0, function* () {
                            const outcome = yield updatePatient(tx, patient, mapped);
                            yield touchSyncSeen(tx, mapped.medistudio_appointment_id);
                            return outcome;
                        }));
                        if (result === "updated")
                            stats.updated += 1;
                        else
                            stats.skipped += 1;
                        continue;
                    }
                    const existing = findExisting(patients, mapped);
                    if (existing) {
                        if (!APPLY) {
                            stats.updated += 1;
                            console.log(`[DRY] match ${mapped.full_name} (${mapped.appointment_time}) -> ${existing.full_name} [${existing.status}]`);
                            continue;
                        }
                        const outcome = yield (0, db_1.withTransaction)((tx) => __awaiter(this, void 0, void 0, function* () {
                            const result = yield updatePatient(tx, existing, mapped);
                            yield insertSyncSeen(tx, mapped.medistudio_appointment_id, existing.id);
                            return result;
                        }));
                        existing.medistudio_appointment_id = mapped.medistudio_appointment_id;
                        seen.set(mapped.medistudio_appointment_id, existing.id);
                        if (outcome === "updated")
                            stats.updated += 1;
                        else
                            stats.skipped += 1;
                        console.log(`[SYNC] riconciliato ${mapped.full_name} -> ${existing.full_name}`);
                        continue;
                    }
                    if (!APPLY) {
                        stats.created += 1;
                        console.log(`[DRY] insert ${mapped.full_name} (${mapped.appointment_time})`);
                        continue;
                    }
                    const newId = yield (0, db_1.withTransaction)((tx) => __awaiter(this, void 0, void 0, function* () {
                        const inserted = yield (0, db_1.txQuery)(tx, INSERT_PATIENT, params(mapped));
                        const id = inserted[0].id;
                        yield insertSyncSeen(tx, mapped.medistudio_appointment_id, id);
                        return id;
                    }));
                    seen.set(mapped.medistudio_appointment_id, newId);
                    const createdPatient = {
                        id: newId,
                        full_name: mapped.full_name,
                        appointment_time: mapped.appointment_time,
                        status: "prenotato",
                        assigned_number: null,
                        medistudio_appointment_id: mapped.medistudio_appointment_id,
                        tax_code: mapped.tax_code,
                    };
                    patientById.set(newId, createdPatient);
                    patients.push(createdPatient);
                    stats.created += 1;
                }
                catch (rowErr) {
                    stats.skipped += 1;
                    console.error(`[MEDISTUDIO] Riga ${mapped.medistudio_appointment_id} saltata: ${(rowErr === null || rowErr === void 0 ? void 0 : rowErr.message) || rowErr}`);
                }
            }
            yield finishLog("ok");
            console.log(`[MEDISTUDIO] ${APPLY ? "APPLY" : "DRY-RUN"} ${FROM} -> ${TO}: ` +
                `letti ${stats.read}, creati ${stats.created}, aggiornati ${stats.updated}, saltati ${stats.skipped}`);
        }
        catch (err) {
            yield finishLog("error", err);
            console.error(`[MEDISTUDIO] Errore sync: ${(err === null || err === void 0 ? void 0 : err.message) || err}`);
            throw err;
        }
    });
}
/* ── Main ──────────────────────────────────────────────────── */
function main() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!LOOP) {
            yield runOnce();
            yield (0, db_1.closePool)();
            return;
        }
        let stopping = false;
        const stop = () => __awaiter(this, void 0, void 0, function* () {
            if (stopping)
                return;
            stopping = true;
            yield (0, db_1.closePool)().catch(() => { });
            process.exit(0);
        });
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        const loop = () => __awaiter(this, void 0, void 0, function* () {
            try {
                yield runOnce();
            }
            catch (_a) {
                // runOnce ha già loggato l'errore; il loop riprova.
            }
            if (!stopping) {
                setTimeout(loop, INTERVAL_MS);
            }
        });
        console.log(`[MEDISTUDIO] Loop ogni ${Math.round(INTERVAL_MS / 1000)} s, finestra ${WINDOW_DAYS} giorni.`);
        yield loop();
    });
}
main().catch((err) => __awaiter(void 0, void 0, void 0, function* () {
    console.error("[MEDISTUDIO] Errore fatale:", (err === null || err === void 0 ? void 0 : err.message) || err);
    yield (0, db_1.closePool)().catch(() => { });
    process.exit(1);
}));
