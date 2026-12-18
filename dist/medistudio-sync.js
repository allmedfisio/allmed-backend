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
 * - Finestra: oggi -> +MEDISTUDIO_SYNC_DAYS giorni (default 7), ricalcolata
 *   a ogni giro (non congelata all'avvio del servizio).
 * - Chiave: Appointments.UniqueID -> patients.medistudio_appointment_id.
 * - Crea solo pazienti `prenotato`; non tocca mai lo stato operativo se non
 *   per annullare un appuntamento disdetto in Medistudio.
 * - Numero di coda: NON assegnato qui; lo assegna l'arrivo.
 * - Riconciliazione iniziale: CF+orario oppure nome normalizzato+orario.
 * - sync_seen: un appuntamento già visto e poi cancellato non viene
 *   reimportato; se ricompare attivo, il paziente viene riattivato.
 * - Stati sincronizzati: tutti tranne 2 (disdetto). NULL e -1 sono blocchi
 *   studio/turni senza paziente e restano fuori.
 * - Gli appuntamenti già in coda (in_attesa/in_visita) non cambiano stato o
 *   numero in silenzio: uno spostamento o una disdetta imposta
 *   medistudio_event ('spostato' | 'annullato') e decide la segreteria.
 *
 * Uso:
 *   node dist/medistudio-sync.js            # dry-run
 *   node dist/medistudio-sync.js --apply    # scrive
 *   node dist/medistudio-sync.js --apply --loop
 */
const MEDISTUDIO_CONFIG = {
    server: process.env.MEDISTUDIO_SERVER || "100.86.232.104",
    port: Number(process.env.MEDISTUDIO_PORT || 50484),
    database: process.env.MEDISTUDIO_DB || "stMedicoDB",
    user: process.env.MEDISTUDIO_USER || "stmedico_ro",
    password: process.env.MEDISTUDIO_PASSWORD || "",
    options: { encrypt: false, trustServerCertificate: true },
    connectionTimeout: 15000,
    requestTimeout: 60000,
    pool: { min: 0, max: 2, idleTimeoutMillis: 60000 },
};
const WINDOW_DAYS = Number(process.env.MEDISTUDIO_SYNC_DAYS || 365);
const INTERVAL_MS = Number(process.env.MEDISTUDIO_SYNC_INTERVAL_MS || 30000);
const DOCTORS_INTERVAL_MS = 60 * 1000;
const LOG_RETENTION_DAYS = 7;
const APPLY = process.argv.includes("--apply");
const LOOP = process.argv.includes("--loop");
/** Stati presenti in Medistudio (4 e 11 non compaiono oggi). */
const KNOWN_STATUSES = new Set([-1, 0, 1, 2, 3, 5, 6, 7, 8, 9, 10, 12]);
const warnedStatuses = new Set();
let lastDoctorsSyncAt = 0;
let lastSeenTouchAt = 0;
let lastLogCleanupAt = 0;
let lastSummaryLogAt = 0;
function addDays(isoDate, days) {
    const d = new Date(`${isoDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}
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
function isNullish(value) {
    return value === null || value === undefined;
}
function sameText(a, b) {
    const left = isNullish(a) ? "" : String(a).trim();
    const right = isNullish(b) ? "" : String(b).trim();
    return left === right;
}
function nullableTextChanged(mapped, current) {
    // Le UPDATE usano COALESCE: un valore Medistudio nullo non sovrascrive
    // quello già presente in AllMed.
    return mapped !== null && !sameText(mapped, current);
}
function sameBool(a, b) {
    return Boolean(a) === Boolean(b);
}
/* ── Pool Medistudio persistente ───────────────────────────── */
let medistudioPoolPromise = null;
function getMedistudioPool() {
    if (!MEDISTUDIO_CONFIG.password) {
        throw new Error("MEDISTUDIO_PASSWORD mancante nel .env");
    }
    if (!medistudioPoolPromise) {
        const pool = new sql.ConnectionPool(MEDISTUDIO_CONFIG);
        medistudioPoolPromise = pool
            .connect()
            .then((connected) => {
            connected.on("error", (err) => {
                console.error("[MEDISTUDIO] Errore del pool:", err.message);
            });
            return connected;
        })
            .catch((err) => {
            medistudioPoolPromise = null;
            throw err;
        });
    }
    return medistudioPoolPromise;
}
function closeMedistudioPool() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!medistudioPoolPromise)
            return;
        const current = medistudioPoolPromise;
        medistudioPoolPromise = null;
        try {
            const pool = yield current;
            yield pool.close();
        }
        catch (_a) {
            // Pool già chiuso o connessione caduta: niente da fare.
        }
    });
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
    a.cellulare        AS appuntamentoCellulare,
    a.CellulareNorm    AS appuntamentoCellulareNorm,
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
  AND a.Status IS NOT NULL
  AND a.Status NOT IN (-1, 2)
ORDER BY a.StartDate, a.UniqueID;
`;
function readMedistudio(from, to) {
    return __awaiter(this, void 0, void 0, function* () {
        const pool = yield getMedistudioPool();
        const request = pool.request();
        request.input("from", sql.VarChar(10), from);
        request.input("to", sql.VarChar(10), to);
        const result = yield request.query(QUERY);
        return result.recordset;
    });
}
/**
 * Rilegge un piccolo insieme di appuntamenti per ID, senza il filtro della
 * finestra: serve a riconoscere spostamenti oltre la finestra e disdette
 * (Status 2) o sparizioni (cestino) di pazienti già in coda.
 */
function readAppointmentsByIds(ids) {
    return __awaiter(this, void 0, void 0, function* () {
        const result = new Map();
        if (ids.length === 0)
            return result;
        const pool = yield getMedistudioPool();
        for (let offset = 0; offset < ids.length; offset += 500) {
            const chunk = ids.slice(offset, offset + 500);
            const request = pool.request();
            const placeholders = chunk.map((id, index) => {
                request.input(`id${index}`, sql.Int, id);
                return `@id${index}`;
            });
            const rows = yield request.query(`SELECT UniqueID, Status, StartDate, EndDate
         FROM dbo.Appointments
        WHERE UniqueID IN (${placeholders.join(", ")})`);
            for (const row of rows.recordset) {
                result.set(Number(row.UniqueID), row);
            }
        }
        return result;
    });
}
function readMedici() {
    return __awaiter(this, void 0, void 0, function* () {
        const pool = yield getMedistudioPool();
        const result = yield pool.request().query(`
    SELECT id, titolo, cognome, nome, studioUtilizzato,
           obsoleto, NascostoAgenda
      FROM dbo.medici
     ORDER BY cognome, nome
  `);
        return result.recordset;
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
function readPresenze(today) {
    return __awaiter(this, void 0, void 0, function* () {
        const pool = yield getMedistudioPool();
        const request = pool.request();
        request.input("today", sql.VarChar(10), today);
        const result = yield request.query(`SELECT IdMedico, IdStudio
       FROM dbo.PresenzeMedici
      WHERE CAST(Giorno AS date) = CAST(@today AS date)`);
        const map = new Map();
        for (const row of result.recordset) {
            const id = Number(row.IdMedico);
            if (!Number.isFinite(id))
                continue;
            map.set(id, row.IdStudio == null ? null : Number(row.IdStudio));
        }
        return map;
    });
}
function readAppointmentDoctorIds(today) {
    return __awaiter(this, void 0, void 0, function* () {
        const pool = yield getMedistudioPool();
        const request = pool.request();
        request.input("today", sql.VarChar(10), today);
        const result = yield request.query(`SELECT DISTINCT ResourceID
       FROM dbo.Appointments
      WHERE StartDate >= CONVERT(datetime, @today)
        AND StartDate <  DATEADD(day, 1, CONVERT(datetime, @today))
        AND ResourceID IS NOT NULL
        AND Status IS NOT NULL
        AND Status NOT IN (-1, 2)`);
        const set = new Set();
        for (const row of result.recordset) {
            const id = Number(row.ResourceID);
            if (Number.isFinite(id))
                set.add(id);
        }
        return set;
    });
}
/** "Studio {N}" da IdStudio; null se non è un codice studio valido. */
function studioFromPresenceId(id) {
    if (id == null || !Number.isFinite(id) || id <= 0)
        return null;
    return `Studio ${id}`;
}
function dateOnly(value) {
    if (!value)
        return null;
    try {
        return new Date(value).toISOString().slice(0, 10);
    }
    catch (_a) {
        return null;
    }
}
/**
 * Attiva i medici in turno oggi (da PresenzeMedici), con fallback sui medici
 * che hanno appuntamenti oggi. Esclude obsoleti, nascosti e INFERMERIA.
 * Rispetta gli override del giorno: rimozione (removed_on), studio cambiato
 * (study_override_on) e aggiunte manuali (manual/manual_on).
 */
function syncActiveDoctors(medici) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, _b;
        const today = (0, dates_1.todayInRome)();
        // Dalle 19:50 la giornata è chiusa per i medici: nessuno va (ri)attivato
        // fino al giorno successivo, quando il sync riparte dai turni del nuovo giorno.
        const afterClose = (0, dates_1.isDoctorsClosingTimeReached)();
        const presenze = yield readPresenze(today);
        const apptDoctors = yield readAppointmentDoctorIds(today);
        const eligible = new Map();
        for (const m of medici) {
            const name = [m.titolo, m.cognome, m.nome]
                .filter(Boolean)
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
            if (!name || /^infermeria\b/i.test(name))
                continue;
            if (m.obsoleto || m.NascostoAgenda)
                continue;
            eligible.set(m.id, m);
        }
        const desired = new Map();
        const addDesired = (medId, presenceStudio) => {
            var _a, _b;
            const medico = eligible.get(medId);
            if (!medico)
                return;
            const name = [medico.titolo, medico.cognome, medico.nome]
                .filter(Boolean)
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
            const study = (_b = (_a = studioFromPresenceId(presenceStudio)) !== null && _a !== void 0 ? _a : medico.studioUtilizzato) !== null && _b !== void 0 ? _b : "N/A";
            desired.set(medId, { name, study });
        };
        if (!afterClose) {
            for (const [id, studio] of presenze)
                addDesired(id, studio);
            for (const id of apptDoctors) {
                if (!presenze.has(id))
                    addDesired(id, null);
            }
        }
        if (!APPLY) {
            console.log(`[DRY] medici attivi oggi: ${desired.size}${afterClose ? " (dopo chiusura 19:50)" : ""}`);
            return;
        }
        const rows = yield (0, db_1.query)(`SELECT id, name, study, medistudio_doctor_id, active, manual,
            manual_on, removed_on, study_override_on
       FROM dbo.doctors`);
        const byMedistudio = new Map();
        for (const r of rows) {
            if (r.medistudio_doctor_id != null) {
                byMedistudio.set(Number(r.medistudio_doctor_id), r);
            }
        }
        // Attiva / aggiorna i medici desiderati.
        for (const [medId, d] of desired) {
            const row = byMedistudio.get(medId);
            if (row) {
                if (dateOnly(row.removed_on) === today)
                    continue; // rimosso oggi
                const sets = [];
                const params = { id: row.id };
                if (!row.active) {
                    sets.push("active = 1");
                }
                if (dateOnly(row.study_override_on) !== today) {
                    if (String((_a = row.study) !== null && _a !== void 0 ? _a : "") !== String((_b = d.study) !== null && _b !== void 0 ? _b : "")) {
                        sets.push("study = @study");
                        params.study = d.study;
                    }
                }
                if (!row.manual && row.name !== d.name) {
                    sets.push("name = @name");
                    params.name = d.name;
                }
                if (dateOnly(row.removed_on) && dateOnly(row.removed_on) !== today) {
                    sets.push("removed_on = NULL");
                }
                if (dateOnly(row.study_override_on) &&
                    dateOnly(row.study_override_on) !== today) {
                    sets.push("study_override_on = NULL");
                }
                if (sets.length) {
                    sets.push("updated_at = SYSUTCDATETIME()");
                    yield (0, db_1.query)(`UPDATE dbo.doctors SET ${sets.join(", ")} WHERE id = @id`, params);
                }
            }
            else {
                yield (0, db_1.query)(`INSERT INTO dbo.doctors (name, study, medistudio_doctor_id, active, manual)
         VALUES (@name, @study, @medistudio_doctor_id, 1, 0)`, { name: d.name, study: d.study, medistudio_doctor_id: medId });
            }
        }
        // Disattiva chi non è più in turno oggi (salvo manuali di oggi).
        // Dalle 19:50 disattiva tutti, compresi i manuali aggiunti in giornata.
        for (const r of rows) {
            if (!r.active)
                continue;
            if (!afterClose &&
                r.medistudio_doctor_id != null &&
                desired.has(Number(r.medistudio_doctor_id))) {
                continue;
            }
            if (!afterClose && r.manual && dateOnly(r.manual_on) === today)
                continue;
            if (dateOnly(r.removed_on) === today)
                continue;
            yield (0, db_1.query)(`UPDATE dbo.doctors
          SET active = 0,
              last_patient = NULL,
              updated_at = SYSUTCDATETIME()
        WHERE id = @id`, { id: r.id });
        }
        console.log(`[MEDISTUDIO] Medici attivi oggi: ${desired.size}${afterClose ? " (chiusura 19:50)" : ""}`);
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
        phone: clean(row.CellulareNorm) ||
            clean(row.cellulare) ||
            clean(row.appuntamentoCellulareNorm) ||
            clean(row.appuntamentoCellulare),
        tax_code: provisional ? null : clean(row.codfiscale),
        birth_date: provisional ? null : wallDate(row.nascitaData),
        service: clean(row.prestazione),
        study: clean(row.studioUtilizzato) || clean(row.medicoStudio),
        notes: clean(row.noteSegreteria),
        sms_optout: provisional ? 0 : row.diniegoSMS ? 1 : 0,
        is_provisional: provisional ? 1 : 0,
        is_reminder: reminder ? 1 : 0,
        medistudio_appointment_id: row.UniqueID,
        medistudio_patient_id: provisional ? null : ((_a = row.idPaziente) !== null && _a !== void 0 ? _a : null),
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
   medistudio_patient_id, medistudio_doctor_id, medistudio_status, source)
OUTPUT INSERTED.id
VALUES
  (@full_name, @appointment_time, @appointment_end, 'prenotato',
   @assigned_doctor_name, NULL, @phone, NULL,
   @tax_code, @birth_date, @service, @study, @notes, @sms_optout,
   @is_provisional, @is_reminder, @medistudio_appointment_id,
   @medistudio_patient_id, @medistudio_doctor_id, @medistudio_status, 'medistudio')`;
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
  medistudio_event = NULL,
  source = 'medistudio',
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
  medistudio_event =
    CASE WHEN medistudio_event = 'annullato' THEN NULL ELSE medistudio_event END,
  source = 'medistudio',
  updated_at = SYSUTCDATETIME()
WHERE id = @id`;
const REACTIVATE_PATIENT = `
UPDATE dbo.patients SET
  status = 'prenotato',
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
  medistudio_event = NULL,
  source = 'medistudio',
  updated_at = SYSUTCDATETIME()
OUTPUT INSERTED.id
WHERE id = @id AND status = 'annullato'`;
const RESCHEDULE_PRENOTATO = `
UPDATE dbo.patients SET
  appointment_time = @appointment_time,
  appointment_end = @appointment_end,
  medistudio_status = @medistudio_status,
  medistudio_event = NULL,
  updated_at = SYSUTCDATETIME()
OUTPUT INSERTED.id
WHERE id = @id`;
const MOVE_QUEUE_PATIENT = `
UPDATE dbo.patients SET
  appointment_time = @appointment_time,
  appointment_end = @appointment_end,
  medistudio_status = @medistudio_status,
  medistudio_event = 'spostato',
  updated_at = SYSUTCDATETIME()
OUTPUT INSERTED.id
WHERE id = @id
  AND (appointment_time <> @appointment_time
       OR medistudio_event IS NULL
       OR medistudio_event <> 'spostato'
       OR medistudio_status IS NULL
       OR medistudio_status <> @medistudio_status)`;
const CANCEL_QUEUE_PATIENT = `
UPDATE dbo.patients SET
  medistudio_status = 2,
  medistudio_event = 'annullato',
  updated_at = SYSUTCDATETIME()
OUTPUT INSERTED.id
WHERE id = @id
  AND (medistudio_status IS NULL OR medistudio_status <> 2)`;
const CANCEL_PRENOTATO = `
UPDATE dbo.patients SET
  status = 'annullato',
  medistudio_status = 2,
  medistudio_event = 'annullato',
  updated_at = SYSUTCDATETIME()
OUTPUT INSERTED.id
WHERE id = @id AND status <> 'annullato'`;
const UPDATE_QUEUE_STATUS = `
UPDATE dbo.patients SET
  medistudio_status = @medistudio_status,
  updated_at = SYSUTCDATETIME()
OUTPUT INSERTED.id
WHERE id = @id
  AND (medistudio_status IS NULL OR medistudio_status <> @medistudio_status)`;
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
/** Campi che il sync `prenotato` riscrive davvero. */
function patientNeedsPrenotatoUpdate(patient, mapped) {
    return (!sameText(patient.full_name, mapped.full_name) ||
        wallClock(patient.appointment_time) !== mapped.appointment_time ||
        wallClock(patient.appointment_end) !== mapped.appointment_end ||
        !sameText(patient.assigned_doctor_name, mapped.assigned_doctor_name) ||
        nullableTextChanged(mapped.phone, patient.phone) ||
        nullableTextChanged(mapped.tax_code, patient.tax_code) ||
        (mapped.birth_date !== null &&
            wallDate(patient.birth_date) !== mapped.birth_date) ||
        nullableTextChanged(mapped.service, patient.service) ||
        nullableTextChanged(mapped.study, patient.study) ||
        nullableTextChanged(mapped.notes, patient.notes) ||
        !sameBool(patient.sms_optout, mapped.sms_optout) ||
        !sameBool(patient.is_provisional, mapped.is_provisional) ||
        !sameBool(patient.is_reminder, mapped.is_reminder) ||
        patient.medistudio_patient_id !== mapped.medistudio_patient_id ||
        patient.medistudio_doctor_id !== mapped.medistudio_doctor_id ||
        patient.medistudio_status !== mapped.medistudio_status);
}
/** Campi Medistudio-only, usati per completati e archiviati. */
function medistudioFieldsChanged(patient, mapped) {
    return (patient.medistudio_patient_id !== mapped.medistudio_patient_id ||
        patient.medistudio_doctor_id !== mapped.medistudio_doctor_id ||
        patient.medistudio_status !== mapped.medistudio_status);
}
/** Anagrafica aggiornata dal sync per chi è già in coda. */
function anagFieldsChanged(patient, mapped) {
    return (nullableTextChanged(mapped.phone, patient.phone) ||
        nullableTextChanged(mapped.tax_code, patient.tax_code) ||
        (mapped.birth_date !== null &&
            wallDate(patient.birth_date) !== mapped.birth_date) ||
        !sameBool(patient.sms_optout, mapped.sms_optout) ||
        medistudioFieldsChanged(patient, mapped) ||
        patient.medistudio_event === "annullato");
}
function insertSyncSeen(transaction, appointmentId, patientId) {
    return __awaiter(this, void 0, void 0, function* () {
        yield (0, db_1.txQuery)(transaction, `INSERT INTO dbo.sync_seen (medistudio_appointment_id, patient_id)
     VALUES (@appointment_id, @patient_id)`, { appointment_id: appointmentId, patient_id: patientId });
    });
}
/**
 * Marca un appuntamento come disdetto. Per un `prenotato` lo toglie dalla
 * coda; per chi è già `in_attesa`/`in_visita` lascia stato e numero e mette
 * il badge, così decide la segreteria.
 */
function cancelPatient(patient) {
    return __awaiter(this, void 0, void 0, function* () {
        if (patient.status === "annullato")
            return false;
        if (patient.status === "prenotato") {
            if (!APPLY) {
                console.log(`[DRY] annulla ${patient.full_name}`);
                return true;
            }
            const rows = yield (0, db_1.query)(CANCEL_PRENOTATO, {
                id: patient.id,
            });
            return rows.length > 0;
        }
        if (patient.status === "in_attesa" || patient.status === "in_visita") {
            if (!APPLY) {
                console.log(`[DRY] segnala annullato in coda: ${patient.full_name}`);
                return true;
            }
            const rows = yield (0, db_1.query)(CANCEL_QUEUE_PATIENT, {
                id: patient.id,
            });
            return rows.length > 0;
        }
        return false;
    });
}
/**
 * Applica uno spostamento. Per un `prenotato` aggiorna l'orario; per chi è
 * già in coda aggiorna l'orario ma non stato/numero e mette il badge.
 */
function movePatient(patient, newTime, newEnd, newStatus) {
    return __awaiter(this, void 0, void 0, function* () {
        if (patient.status === "prenotato") {
            if (!APPLY) {
                console.log(`[DRY] sposta ${patient.full_name} -> ${newTime}`);
                return "updated";
            }
            const rows = yield (0, db_1.query)(RESCHEDULE_PRENOTATO, {
                id: patient.id,
                appointment_time: newTime,
                appointment_end: newEnd,
                medistudio_status: newStatus,
            });
            return rows.length ? "updated" : "none";
        }
        if (patient.status === "in_attesa" || patient.status === "in_visita") {
            if (!APPLY) {
                console.log(`[DRY] segnala spostato in coda: ${patient.full_name} -> ${newTime}`);
                return "moved";
            }
            const rows = yield (0, db_1.query)(MOVE_QUEUE_PATIENT, {
                id: patient.id,
                appointment_time: newTime,
                appointment_end: newEnd,
                medistudio_status: newStatus,
            });
            return rows.length ? "moved" : "none";
        }
        return "none";
    });
}
/** Allinea solo il badge di stato per un appuntamento fuori finestra. */
function updateQueueStatus(patient, newStatus) {
    return __awaiter(this, void 0, void 0, function* () {
        if (!APPLY) {
            console.log(`[DRY] aggiorna stato ${patient.full_name}: ${patient.medistudio_status} -> ${newStatus}`);
            return true;
        }
        const rows = yield (0, db_1.query)(UPDATE_QUEUE_STATUS, {
            id: patient.id,
            medistudio_status: newStatus,
        });
        return rows.length > 0;
    });
}
/**
 * Controlla i pazienti operativi che non compaiono nella finestra: possono
 * essere stati spostati fuori finestra, disdetti (Status 2) o cancellati
 * (spariti da Appointments, quindi nel cestino).
 */
function reconcileOpenPatients(windowIds, stats) {
    return __awaiter(this, void 0, void 0, function* () {
        const open = yield (0, db_1.query)(`SELECT id, full_name, status, appointment_time, appointment_end,
            medistudio_appointment_id, medistudio_status
       FROM dbo.patients
      WHERE medistudio_appointment_id IS NOT NULL
        AND status IN ('prenotato', 'in_attesa', 'in_visita')`);
        const missing = open.filter((patient) => !windowIds.has(Number(patient.medistudio_appointment_id)));
        if (missing.length === 0)
            return;
        const appointments = yield readAppointmentsByIds(missing.map((patient) => Number(patient.medistudio_appointment_id)));
        for (const patient of missing) {
            const appointmentId = Number(patient.medistudio_appointment_id);
            const found = appointments.get(appointmentId);
            // Sparito da Appointments o passato a Status 2: disdetto.
            if (!found ||
                found.Status === null ||
                found.Status === 2 ||
                found.Status === -1) {
                if (yield cancelPatient(patient)) {
                    stats.cancelled += 1;
                }
                continue;
            }
            if (!KNOWN_STATUSES.has(found.Status) && !warnedStatuses.has(found.Status)) {
                warnedStatuses.add(found.Status);
                console.warn(`[MEDISTUDIO] Stato sconosciuto ${found.Status} sull'appuntamento ${appointmentId}: importato come prenotato.`);
            }
            const newTime = wallClock(found.StartDate);
            if (newTime && wallClock(patient.appointment_time) !== newTime) {
                const outcome = yield movePatient(patient, newTime, wallClock(found.EndDate), found.Status);
                if (outcome === "updated")
                    stats.updated += 1;
                else if (outcome === "moved")
                    stats.moved += 1;
                continue;
            }
            // Stesso orario ma badge diverso (es. 1 -> 8): allinea lo stato.
            if (patient.medistudio_status !== found.Status) {
                if (yield updateQueueStatus(patient, found.Status)) {
                    stats.updated += 1;
                }
            }
        }
    });
}
/** Aggiorna una volta l'ora `sync_seen.last_synced_at` in un colpo solo. */
function touchStaleSeen() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!APPLY)
            return;
        if (Date.now() - lastSeenTouchAt < 60 * 60 * 1000)
            return;
        lastSeenTouchAt = Date.now();
        yield (0, db_1.query)(`UPDATE dbo.sync_seen
        SET last_synced_at = SYSUTCDATETIME()
      WHERE last_synced_at < DATEADD(hour, -1, SYSUTCDATETIME())`);
    });
}
/** Retention di sync_log: 7 giorni. */
function cleanupLogs() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!APPLY)
            return;
        if (Date.now() - lastLogCleanupAt < 60 * 60 * 1000)
            return;
        lastLogCleanupAt = Date.now();
        try {
            const deleted = yield (0, db_1.query)(`DELETE FROM dbo.sync_log
       OUTPUT DELETED.id
        WHERE started_at < DATEADD(day, -${LOG_RETENTION_DAYS}, SYSUTCDATETIME())`);
            if (deleted.length) {
                console.log(`[MEDISTUDIO] sync_log: eliminate ${deleted.length} righe oltre ${LOG_RETENTION_DAYS} giorni.`);
            }
        }
        catch (err) {
            console.error(`[MEDISTUDIO] Pulizia sync_log fallita: ${(err === null || err === void 0 ? void 0 : err.message) || err}`);
        }
    });
}
/* ── Run ───────────────────────────────────────────────────── */
function runOnce() {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, _b, _c, _d;
        const from = (0, dates_1.todayInRome)();
        const to = addDays(from, WINDOW_DAYS);
        const stats = {
            read: 0,
            created: 0,
            updated: 0,
            cancelled: 0,
            moved: 0,
            skipped: 0,
        };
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
              patients_cancelled = @cancelled,
              patients_moved = @moved,
              error_message = @error
        WHERE id = @id`, {
                id: logId,
                status,
                read: stats.read,
                created: stats.created,
                updated: stats.updated,
                skipped: stats.skipped,
                cancelled: stats.cancelled,
                moved: stats.moved,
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
            const appointments = yield readMedistudio(from, to);
            stats.read = appointments.length;
            // I medici cambiano raramente: un riallineamento al minuto è sufficiente.
            if (!APPLY || Date.now() - lastDoctorsSyncAt >= DOCTORS_INTERVAL_MS) {
                try {
                    const medici = yield readMedici();
                    yield syncMedici(medici);
                    yield syncActiveDoctors(medici);
                    if (APPLY)
                        lastDoctorsSyncAt = Date.now();
                }
                catch (err) {
                    // Non bloccare il sync appuntamenti per un problema sui medici.
                    console.error(`[MEDISTUDIO] Sync medici fallita: ${(err === null || err === void 0 ? void 0 : err.message) || err}`);
                }
            }
            const doctors = yield loadDoctors();
            const patients = yield (0, db_1.query)(`SELECT * FROM dbo.patients`);
            const patientById = new Map(patients.map((p) => [String(p.id), p]));
            const seenRows = yield (0, db_1.query)(`SELECT medistudio_appointment_id, patient_id FROM dbo.sync_seen`);
            const seen = new Map(seenRows.map((s) => [s.medistudio_appointment_id, s.patient_id]));
            const windowIds = new Set();
            for (const row of appointments) {
                const appointmentId = Number(row.UniqueID);
                if (!Number.isFinite(appointmentId)) {
                    stats.skipped += 1;
                    continue;
                }
                windowIds.add(appointmentId);
                if (!KNOWN_STATUSES.has(row.Status) && !warnedStatuses.has(row.Status)) {
                    warnedStatuses.add(row.Status);
                    console.warn(`[MEDISTUDIO] Stato sconosciuto ${row.Status} sull'appuntamento ${appointmentId}: importato come prenotato.`);
                }
                const hasPatient = row.idPaziente !== null && row.idPaziente !== undefined;
                const reminder = !looksLikeName(row.Subject);
                const mapped = toAllMed(row, !hasPatient, reminder);
                if (!mapped.appointment_time) {
                    stats.skipped += 1;
                    continue;
                }
                const doctor = resolveDoctor(doctors, (_a = mapped.medistudio_doctor_id) !== null && _a !== void 0 ? _a : null, mapped.assigned_doctor_name);
                mapped.assigned_doctor_name = doctor.name;
                if (doctor.mapDoctorId && APPLY) {
                    try {
                        yield mapDoctor(doctor.mapDoctorId, mapped.medistudio_doctor_id);
                    }
                    catch (_e) {
                        // Unique index già occupato da un altro medico: si prosegue per nome.
                    }
                }
                try {
                    if (seen.has(appointmentId)) {
                        const patientId = seen.get(appointmentId);
                        if (!patientId) {
                            stats.skipped += 1;
                            continue;
                        }
                        const patient = patientById.get(patientId);
                        if (!patient) {
                            stats.skipped += 1;
                            continue;
                        }
                        if (patient.status === "completato" ||
                            patient.status === "in_archivio") {
                            if (anagFieldsChanged(patient, mapped)) {
                                if (!APPLY) {
                                    console.log(`[DRY] aggiorna anagrafica ${patient.full_name} [${patient.status}]`);
                                    stats.updated += 1;
                                }
                                else {
                                    yield (0, db_1.withTransaction)((tx) => (0, db_1.txQuery)(tx, UPDATE_ANAG, params(mapped, patient.id)));
                                    patient.phone = (_b = mapped.phone) !== null && _b !== void 0 ? _b : patient.phone;
                                    patient.tax_code = (_c = mapped.tax_code) !== null && _c !== void 0 ? _c : patient.tax_code;
                                    patient.birth_date = (_d = mapped.birth_date) !== null && _d !== void 0 ? _d : patient.birth_date;
                                    patient.sms_optout = mapped.sms_optout;
                                    patient.medistudio_status = mapped.medistudio_status;
                                    stats.updated += 1;
                                }
                            }
                            continue;
                        }
                        // Un annullato che ricompare attivo in Medistudio torna prenotato.
                        if (patient.status === "annullato") {
                            if (!APPLY) {
                                console.log(`[DRY] riattiva ${patient.full_name}`);
                                stats.updated += 1;
                                continue;
                            }
                            const rows = yield (0, db_1.query)(REACTIVATE_PATIENT, Object.assign({}, params(mapped, patient.id)));
                            if (rows.length) {
                                patient.status = "prenotato";
                                patient.medistudio_event = null;
                                patient.appointment_time = mapped.appointment_time;
                                patient.medistudio_status = mapped.medistudio_status;
                                stats.updated += 1;
                            }
                            continue;
                        }
                        if (patient.status === "in_attesa" || patient.status === "in_visita") {
                            const moved = wallClock(patient.appointment_time) !==
                                mapped.appointment_time;
                            if (moved && mapped.appointment_time) {
                                const outcome = yield movePatient(patient, mapped.appointment_time, mapped.appointment_end, mapped.medistudio_status);
                                if (outcome === "moved") {
                                    stats.moved += 1;
                                    patient.appointment_time = mapped.appointment_time;
                                    patient.appointment_end = mapped.appointment_end;
                                    patient.medistudio_status = mapped.medistudio_status;
                                    patient.medistudio_event = "spostato";
                                }
                                else if (outcome === "updated") {
                                    stats.updated += 1;
                                    patient.appointment_time = mapped.appointment_time;
                                    patient.appointment_end = mapped.appointment_end;
                                    patient.medistudio_status = mapped.medistudio_status;
                                }
                                continue;
                            }
                            if (anagFieldsChanged(patient, mapped)) {
                                if (!APPLY) {
                                    console.log(`[DRY] aggiorna ${patient.full_name} [${patient.status}]`);
                                    stats.updated += 1;
                                }
                                else {
                                    yield (0, db_1.withTransaction)((tx) => (0, db_1.txQuery)(tx, UPDATE_ANAG, params(mapped, patient.id)));
                                    patient.medistudio_status = mapped.medistudio_status;
                                    patient.medistudio_event =
                                        patient.medistudio_event === "annullato"
                                            ? null
                                            : patient.medistudio_event;
                                    stats.updated += 1;
                                }
                            }
                            continue;
                        }
                        if (patientNeedsPrenotatoUpdate(patient, mapped)) {
                            if (!APPLY) {
                                console.log(`[DRY] update ${mapped.full_name} (${mapped.appointment_time}) [${patient.status}]`);
                                stats.updated += 1;
                            }
                            else {
                                yield (0, db_1.withTransaction)((tx) => (0, db_1.txQuery)(tx, UPDATE_PRENOTATO, params(mapped, patient.id)));
                                patient.full_name = mapped.full_name;
                                patient.appointment_time = mapped.appointment_time;
                                patient.appointment_end = mapped.appointment_end;
                                patient.assigned_doctor_name = mapped.assigned_doctor_name;
                                patient.medistudio_status = mapped.medistudio_status;
                                patient.medistudio_event = null;
                                stats.updated += 1;
                            }
                        }
                        continue;
                    }
                    const existing = findExisting(patients, mapped);
                    if (existing) {
                        if (!APPLY) {
                            console.log(`[DRY] match ${mapped.full_name} (${mapped.appointment_time}) -> ${existing.full_name} [${existing.status}]`);
                            stats.updated += 1;
                            continue;
                        }
                        yield (0, db_1.withTransaction)((tx) => __awaiter(this, void 0, void 0, function* () {
                            yield (0, db_1.txQuery)(tx, UPDATE_PRENOTATO, params(mapped, existing.id));
                            yield insertSyncSeen(tx, appointmentId, existing.id);
                        }));
                        existing.medistudio_appointment_id = appointmentId;
                        existing.medistudio_status = mapped.medistudio_status;
                        seen.set(appointmentId, existing.id);
                        stats.updated += 1;
                        console.log(`[SYNC] riconciliato ${mapped.full_name} -> ${existing.full_name}`);
                        continue;
                    }
                    if (!APPLY) {
                        console.log(`[DRY] insert ${mapped.full_name} (${mapped.appointment_time})`);
                        stats.created += 1;
                        continue;
                    }
                    const newId = yield (0, db_1.withTransaction)((tx) => __awaiter(this, void 0, void 0, function* () {
                        const inserted = yield (0, db_1.txQuery)(tx, INSERT_PATIENT, params(mapped));
                        const id = inserted[0].id;
                        yield insertSyncSeen(tx, appointmentId, id);
                        return id;
                    }));
                    seen.set(appointmentId, newId);
                    const createdPatient = {
                        id: newId,
                        full_name: mapped.full_name,
                        appointment_time: mapped.appointment_time,
                        status: "prenotato",
                        assigned_number: null,
                        medistudio_appointment_id: appointmentId,
                        medistudio_status: mapped.medistudio_status,
                        medistudio_event: null,
                        tax_code: mapped.tax_code,
                    };
                    patientById.set(newId, createdPatient);
                    patients.push(createdPatient);
                    stats.created += 1;
                }
                catch (rowErr) {
                    stats.skipped += 1;
                    console.error(`[MEDISTUDIO] Riga ${appointmentId} saltata: ${(rowErr === null || rowErr === void 0 ? void 0 : rowErr.message) || rowErr}`);
                }
            }
            // Dopo la finestra: spostamenti fuori finestra, disdette e cestino.
            yield reconcileOpenPatients(windowIds, stats);
            yield touchStaleSeen();
            yield cleanupLogs();
            yield finishLog("ok");
            const changed = stats.created + stats.updated + stats.cancelled + stats.moved > 0;
            if (changed ||
                !LOOP ||
                Date.now() - lastSummaryLogAt >= 5 * 60 * 1000) {
                lastSummaryLogAt = Date.now();
                console.log(`[MEDISTUDIO] ${APPLY ? "APPLY" : "DRY-RUN"} ${from} -> ${to}: ` +
                    `letti ${stats.read}, creati ${stats.created}, aggiornati ${stats.updated}, ` +
                    `annullati ${stats.cancelled}, spostati ${stats.moved}, saltati ${stats.skipped}`);
            }
        }
        catch (err) {
            yield finishLog("error", err);
            yield closeMedistudioPool().catch(() => { });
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
            yield closeMedistudioPool();
            yield (0, db_1.closePool)();
            return;
        }
        let stopping = false;
        const stop = () => __awaiter(this, void 0, void 0, function* () {
            if (stopping)
                return;
            stopping = true;
            yield closeMedistudioPool().catch(() => { });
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
        console.log(`[MEDISTUDIO] Loop ogni ${Math.round(INTERVAL_MS / 1000)} s, finestra ${WINDOW_DAYS} giorni, medici ogni 1 min.`);
        yield loop();
    });
}
main().catch((err) => __awaiter(void 0, void 0, void 0, function* () {
    console.error("[MEDISTUDIO] Errore fatale:", (err === null || err === void 0 ? void 0 : err.message) || err);
    yield closeMedistudioPool().catch(() => { });
    yield (0, db_1.closePool)().catch(() => { });
    process.exit(1);
}));
