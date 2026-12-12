import "dotenv/config";
import * as sql from "mssql";
import { query, txQuery, withTransaction, closePool } from "./db";
import { todayInRome } from "./lib/dates";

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
const INTERVAL_MS = Number(
  process.env.MEDISTUDIO_SYNC_INTERVAL_MS || 5 * 60 * 1000,
);
const APPLY = process.argv.includes("--apply");
const LOOP = process.argv.includes("--loop");

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const FROM = todayInRome();
const TO = addDays(FROM, WINDOW_DAYS);

/* ── Helper (derivati dal POC) ─────────────────────────────── */

const NON_NAME =
  /\b(chiusura|chiuso|ferie|pausa|festa|festivo|riunione|corso|formazione|manutenzione|vacanza|assenza|assente|permesso|inventario|magazzino|visita|controllo|seduta|appuntamento|occupato|blocc\w*|no dott\w*)\b/i;

function clean(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s.length ? s : null;
}

function cleanSubject(subject: unknown): string {
  const s = String(subject || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\*+\s*/, "");
  return s || "(senza nome)";
}

function cleanManualName(subject: unknown): string {
  let s = cleanSubject(subject);
  s = s.replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "");
  s = s.replace(
    /(^|[\s'’])([a-zà-öø-ÿ]+)/g,
    (_: string, sep: string, word: string) =>
      sep + word.charAt(0).toUpperCase() + word.slice(1),
  );
  return s;
}

function looksLikeName(subject: unknown): boolean {
  const s = String(subject || "").replace(/\s+/g, " ").trim();
  if (s.startsWith("*")) return false;
  if (s.length < 2) return false;
  if (!/[a-zà-öø-ÿ]/i.test(s)) return false;
  if (NON_NAME.test(s)) return false;
  return true;
}

function wallClock(value: unknown): string | null {
  if (!value) return null;
  try {
    return new Date(value as any).toISOString().slice(0, 19);
  } catch {
    return null;
  }
}

function wallDate(value: unknown): string | null {
  if (!value) return null;
  try {
    return new Date(value as any).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

function normalizeName(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeCf(value: string | null | undefined): string {
  if (!value) return "";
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

async function readMedistudio(): Promise<any[]> {
  if (!MEDISTUDIO.password) {
    throw new Error("MEDISTUDIO_PASSWORD mancante nel .env");
  }
  const pool = new sql.ConnectionPool(MEDISTUDIO);
  await pool.connect();
  try {
    const request = pool.request();
    request.input("from", sql.VarChar(10), FROM);
    request.input("to", sql.VarChar(10), TO);
    const result = await request.query(QUERY);
    return result.recordset as any[];
  } finally {
    await pool.close().catch(() => {});
  }
}

/* ── Medici da Medistudio ──────────────────────────────────── */

interface MedicoRow {
  id: number;
  titolo: string | null;
  cognome: string | null;
  nome: string | null;
  studioUtilizzato: string | null;
  obsoleto: boolean;
  NascostoAgenda: boolean;
}

async function readMedici(): Promise<MedicoRow[]> {
  if (!MEDISTUDIO.password) {
    throw new Error("MEDISTUDIO_PASSWORD mancante nel .env");
  }
  const pool = new sql.ConnectionPool(MEDISTUDIO);
  await pool.connect();
  try {
    const result = await pool.request().query(`
      SELECT id, titolo, cognome, nome, studioUtilizzato,
             obsoleto, NascostoAgenda
        FROM dbo.medici
       ORDER BY cognome, nome
    `);
    return result.recordset as MedicoRow[];
  } finally {
    await pool.close().catch(() => {});
  }
}

interface MedicoSyncRow {
  id: number;
  name: string;
  study: string | null;
  obsoleto: number;
  nascosto: number;
}

function mediciToRows(medici: MedicoRow[]): MedicoSyncRow[] {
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

async function syncMedici(medici: MedicoRow[]): Promise<void> {
  const rows = mediciToRows(medici);

  if (!APPLY) {
    console.log(`[DRY] medici da sincronizzare: ${rows.length}`);
    return;
  }

  for (const r of rows) {
    await query(
      `MERGE dbo.medistudio_doctors AS t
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
         VALUES (@id, @name, @study, @obsoleto, @nascosto);`,
      {
        id: r.id,
        name: r.name,
        study: r.study,
        obsoleto: r.obsoleto,
        nascosto: r.nascosto,
      },
    );
  }

  if (rows.length) {
    const ids = rows.map((r) => r.id).join(",");
    await query(
      `DELETE FROM dbo.medistudio_doctors
        WHERE medistudio_doctor_id NOT IN (${ids})`,
    );
  }

  console.log(`[MEDISTUDIO] Medici sincronizzati: ${rows.length}`);
}

/* ── Mapping ───────────────────────────────────────────────── */

interface MappedPatient {
  full_name: string;
  appointment_time: string | null;
  appointment_end: string | null;
  status: "prenotato";
  assigned_doctor_name: string | null;
  phone: string | null;
  tax_code: string | null;
  birth_date: string | null;
  service: string | null;
  study: string | null;
  notes: string | null;
  sms_optout: number;
  is_provisional: number;
  is_reminder: number;
  medistudio_appointment_id: number;
  medistudio_patient_id: number | null;
  medistudio_doctor_id: number | null;
  medistudio_status: number | null;
}

function toAllMed(
  row: any,
  provisional: boolean,
  reminder: boolean,
): MappedPatient {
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
    medistudio_patient_id: provisional ? null : row.idPaziente ?? null,
    medistudio_doctor_id: row.medicoId ?? null,
    medistudio_status: row.Status ?? null,
  };
}

/* ── Medici ────────────────────────────────────────────────── */

interface DoctorLite {
  id: string;
  name: string;
  medistudio_doctor_id: number | null;
}

async function loadDoctors(): Promise<DoctorLite[]> {
  return query<DoctorLite>(
    `SELECT id, name, medistudio_doctor_id FROM dbo.doctors`,
  );
}

function resolveDoctor(
  doctors: DoctorLite[],
  medicoId: number | null,
  medistudioName: string | null,
): { name: string | null; mapDoctorId: string | null } {
  if (medicoId !== null) {
    const byId = doctors.find((d) => d.medistudio_doctor_id === medicoId);
    if (byId) return { name: byId.name, mapDoctorId: null };
  }
  if (medistudioName) {
    const target = normalizeName(medistudioName);
    const byName = doctors.find((d) => normalizeName(d.name) === target);
    if (byName) {
      const mapDoctorId =
        byName.medistudio_doctor_id === null && medicoId !== null
          ? byName.id
          : null;
      return { name: byName.name, mapDoctorId };
    }
  }
  return { name: medistudioName, mapDoctorId: null };
}

async function mapDoctor(
  doctorId: string,
  medicoId: number,
): Promise<void> {
  await query(
    `UPDATE dbo.doctors
        SET medistudio_doctor_id = @medico_id
      WHERE id = @id AND medistudio_doctor_id IS NULL`,
    { id: doctorId, medico_id: medicoId },
  );
}

/* ── Pazienti ──────────────────────────────────────────────── */

function findExisting(patients: any[], mapped: MappedPatient): any | null {
  const time = mapped.appointment_time;
  if (!time) return null;

  const candidates = patients.filter(
    (p) =>
      p.medistudio_appointment_id === null &&
      wallClock(p.appointment_time) === time,
  );
  if (candidates.length === 0) return null;

  const cf = normalizeCf(mapped.tax_code);
  if (cf) {
    const hit = candidates.find((p) => normalizeCf(p.tax_code) === cf);
    if (hit) return hit;
  }

  const name = normalizeName(mapped.full_name);
  if (name) {
    const hit = candidates.find((p) => normalizeName(p.full_name) === name);
    if (hit) return hit;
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

function params(mapped: MappedPatient, id?: string): Record<string, unknown> {
  const values: Record<string, unknown> = {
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
  if (id !== undefined) values.id = id;
  return values;
}

async function updatePatient(
  transaction: sql.Transaction,
  patient: any,
  mapped: MappedPatient,
): Promise<"updated" | "skipped"> {
  if (patient.status === "completato" || patient.status === "in_archivio") {
    await txQuery(transaction, UPDATE_MEDISTUDIO_ONLY, params(mapped, patient.id));
    return "skipped";
  }
  const sqlText =
    patient.status === "prenotato" ? UPDATE_PRENOTATO : UPDATE_ANAG;
  await txQuery(transaction, sqlText, params(mapped, patient.id));
  return "updated";
}

async function insertSyncSeen(
  transaction: sql.Transaction,
  appointmentId: number,
  patientId: string,
): Promise<void> {
  await txQuery(
    transaction,
    `INSERT INTO dbo.sync_seen (medistudio_appointment_id, patient_id)
     VALUES (@appointment_id, @patient_id)`,
    { appointment_id: appointmentId, patient_id: patientId },
  );
}

async function touchSyncSeen(
  transaction: sql.Transaction,
  appointmentId: number,
): Promise<void> {
  await txQuery(
    transaction,
    `UPDATE dbo.sync_seen
        SET last_synced_at = SYSUTCDATETIME()
      WHERE medistudio_appointment_id = @appointment_id`,
    { appointment_id: appointmentId },
  );
}

/* ── Run ───────────────────────────────────────────────────── */

interface Stats {
  read: number;
  created: number;
  updated: number;
  skipped: number;
}

async function runOnce(): Promise<void> {
  const stats: Stats = { read: 0, created: 0, updated: 0, skipped: 0 };
  let logId: number | null = null;

  const finishLog = async (status: "ok" | "error", error?: unknown) => {
    if (!APPLY || logId === null) return;
    const message =
      error === undefined
        ? null
        : String((error as any)?.message || error).slice(0, 2000);
    await query(
      `UPDATE dbo.sync_log
          SET finished_at = SYSUTCDATETIME(),
              status = @status,
              appointments_read = @read,
              patients_created = @created,
              patients_updated = @updated,
              patients_skipped = @skipped,
              error_message = @error
        WHERE id = @id`,
      {
        id: logId,
        status,
        read: stats.read,
        created: stats.created,
        updated: stats.updated,
        skipped: stats.skipped,
        error: message,
      },
    ).catch(() => {});
  };

  try {
    if (APPLY) {
      const rows = await query<{ id: number }>(
        `INSERT INTO dbo.sync_log (source, status)
         OUTPUT INSERTED.id
         VALUES ('medistudio', 'running')`,
      );
      logId = rows[0].id;
    }

    const appointments = await readMedistudio();
    stats.read = appointments.length;

    const medici = await readMedici();
    await syncMedici(medici);

    const doctors = await loadDoctors();
    const patients = await query<any>(`SELECT * FROM dbo.patients`);
    const patientById = new Map<string, any>(
      patients.map((p) => [String(p.id), p]),
    );

    const seenRows = await query<{
      medistudio_appointment_id: number;
      patient_id: string | null;
    }>(
      `SELECT medistudio_appointment_id, patient_id FROM dbo.sync_seen`,
    );
    const seen = new Map<number, string | null>(
      seenRows.map((s) => [s.medistudio_appointment_id, s.patient_id]),
    );

    for (const row of appointments) {
      const hasPatient = row.idPaziente !== null && row.idPaziente !== undefined;
      const reminder = !looksLikeName(row.Subject);
      const mapped = toAllMed(row, !hasPatient, reminder);

      if (!mapped.appointment_time || mapped.medistudio_appointment_id == null) {
        stats.skipped += 1;
        continue;
      }

      const doctor = resolveDoctor(
        doctors,
        mapped.medistudio_doctor_id ?? null,
        mapped.assigned_doctor_name,
      );
      mapped.assigned_doctor_name = doctor.name;

      if (doctor.mapDoctorId && APPLY) {
        try {
          await mapDoctor(
            doctor.mapDoctorId,
            mapped.medistudio_doctor_id as number,
          );
        } catch {
          // Unique index già occupato da un altro medico: si prosegue per nome.
        }
      }

      try {
        if (seen.has(mapped.medistudio_appointment_id)) {
          const patientId = seen.get(mapped.medistudio_appointment_id);
          if (!patientId) {
            stats.skipped += 1;
            if (APPLY) {
              await withTransaction((tx) =>
                touchSyncSeen(tx, mapped.medistudio_appointment_id),
              );
            }
            continue;
          }

          const patient = patientById.get(patientId);
          if (!patient) {
            stats.skipped += 1;
            if (APPLY) {
              await withTransaction((tx) =>
                touchSyncSeen(tx, mapped.medistudio_appointment_id),
              );
            }
            continue;
          }

          if (!APPLY) {
            const action =
              patient.status === "completato" ||
              patient.status === "in_archivio"
                ? "skip"
                : "update";
            if (action === "skip") stats.skipped += 1;
            else stats.updated += 1;
            console.log(
              `[DRY] ${action} ${mapped.full_name} (${mapped.appointment_time}) [${patient.status}]`,
            );
            continue;
          }

          const result = await withTransaction(async (tx) => {
            const outcome = await updatePatient(tx, patient, mapped);
            await touchSyncSeen(tx, mapped.medistudio_appointment_id);
            return outcome;
          });
          if (result === "updated") stats.updated += 1;
          else stats.skipped += 1;
          continue;
        }

        const existing = findExisting(patients, mapped);
        if (existing) {
          if (!APPLY) {
            stats.updated += 1;
            console.log(
              `[DRY] match ${mapped.full_name} (${mapped.appointment_time}) -> ${existing.full_name} [${existing.status}]`,
            );
            continue;
          }
          const outcome = await withTransaction(async (tx) => {
            const result = await updatePatient(tx, existing, mapped);
            await insertSyncSeen(
              tx,
              mapped.medistudio_appointment_id,
              existing.id,
            );
            return result;
          });
          existing.medistudio_appointment_id = mapped.medistudio_appointment_id;
          seen.set(mapped.medistudio_appointment_id, existing.id);
          if (outcome === "updated") stats.updated += 1;
          else stats.skipped += 1;
          console.log(
            `[SYNC] riconciliato ${mapped.full_name} -> ${existing.full_name}`,
          );
          continue;
        }

        if (!APPLY) {
          stats.created += 1;
          console.log(
            `[DRY] insert ${mapped.full_name} (${mapped.appointment_time})`,
          );
          continue;
        }

        const newId = await withTransaction(async (tx) => {
          const inserted = await txQuery<{ id: string }>(
            tx,
            INSERT_PATIENT,
            params(mapped),
          );
          const id = inserted[0].id;
          await insertSyncSeen(tx, mapped.medistudio_appointment_id, id);
          return id;
        });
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
      } catch (rowErr: any) {
        stats.skipped += 1;
        console.error(
          `[MEDISTUDIO] Riga ${mapped.medistudio_appointment_id} saltata: ${
            rowErr?.message || rowErr
          }`,
        );
      }
    }

    await finishLog("ok");
    console.log(
      `[MEDISTUDIO] ${APPLY ? "APPLY" : "DRY-RUN"} ${FROM} -> ${TO}: ` +
        `letti ${stats.read}, creati ${stats.created}, aggiornati ${stats.updated}, saltati ${stats.skipped}`,
    );
  } catch (err: any) {
    await finishLog("error", err);
    console.error(
      `[MEDISTUDIO] Errore sync: ${err?.message || err}`,
    );
    throw err;
  }
}

/* ── Main ──────────────────────────────────────────────────── */

async function main(): Promise<void> {
  if (!LOOP) {
    await runOnce();
    await closePool();
    return;
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await closePool().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const loop = async (): Promise<void> => {
    try {
      await runOnce();
    } catch {
      // runOnce ha già loggato l'errore; il loop riprova.
    }
    if (!stopping) {
      setTimeout(loop, INTERVAL_MS);
    }
  };

  console.log(
    `[MEDISTUDIO] Loop ogni ${Math.round(INTERVAL_MS / 1000)} s, finestra ${WINDOW_DAYS} giorni.`,
  );
  await loop();
}

main().catch(async (err) => {
  console.error("[MEDISTUDIO] Errore fatale:", err?.message || err);
  await closePool().catch(() => {});
  process.exit(1);
});
