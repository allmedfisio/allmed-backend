import { query } from "./db";
import {
  isCompletedCleanupTimeReached,
  isDoctorsClosingTimeReached,
  todayInRome,
} from "./lib/dates";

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

const POLL_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export type QueryRunner = <T = any>(
  text: string,
  params?: Record<string, unknown>,
) => Promise<T[]>;

export interface CompletedCleanupResult {
  deleted: number;
  archived: number;
}

interface CompletedCandidate {
  id: string;
  full_name: string;
  tax_code: string | null;
  medistudio_patient_id: number | null;
  assigned_doctor_name: string | null;
  doctor_name: string | null;
}

interface FutureAppointment {
  id: string;
  full_name: string;
  tax_code: string | null;
  medistudio_patient_id: number | null;
}

function normalizeMatchName(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeMatchCf(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/\s+/g, "").toUpperCase();
}

/** Stesso paziente tra una visita completata e un futuro appuntamento. */
export function isSamePatientForNextAppointment(
  completed: Pick<
    CompletedCandidate,
    "full_name" | "tax_code" | "medistudio_patient_id"
  >,
  future: Pick<
    FutureAppointment,
    "full_name" | "tax_code" | "medistudio_patient_id"
  >,
): boolean {
  if (
    completed.medistudio_patient_id != null &&
    future.medistudio_patient_id != null
  ) {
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
export function splitCompletedByNextAppointment(
  completed: CompletedCandidate[],
  futureAppointments: FutureAppointment[],
): { toDelete: CompletedCandidate[]; toArchive: CompletedCandidate[] } {
  const toDelete: CompletedCandidate[] = [];
  const toArchive: CompletedCandidate[] = [];

  for (const patient of completed) {
    const hasNextAppointment = futureAppointments.some(
      (future) =>
        future.id !== patient.id &&
        isSamePatientForNextAppointment(patient, future),
    );
    if (hasNextAppointment) {
      toDelete.push(patient);
    } else {
      toArchive.push(patient);
    }
  }

  return { toDelete, toArchive };
}

export async function deactivateDoctorsForClosing(
  now: Date = new Date(),
  run: QueryRunner = query,
): Promise<number> {
  if (!isDoctorsClosingTimeReached(now)) return 0;
  const rows = await run<{ id: string }>(
    `UPDATE dbo.doctors
        SET active = 0,
            last_patient = NULL,
            updated_at = SYSUTCDATETIME()
      OUTPUT INSERTED.id
      WHERE active = 1`,
  );
  if (rows.length > 0) {
    console.log(
      `[DAY-ROLLOVER] Disattivati ${rows.length} medici (chiusura giornata)`,
    );
  }
  return rows.length;
}

export async function closeStaleVisits(
  now: Date = new Date(),
  run: QueryRunner = query,
): Promise<number> {
  const today = todayInRome(now);
  const afterDoctorsClose = isDoctorsClosingTimeReached(now);
  const rows = await run<{ id: string }>(
    afterDoctorsClose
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
                 OR CAST(appointment_time AS date) < @today)`,
    { today },
  );

  if (rows.length > 0) {
    console.log(
      `[DAY-ROLLOVER] Chiusi ${rows.length} pazienti rimasti in visita${
        afterDoctorsClose
          ? " (chiusura giornata)"
          : " da un giorno precedente"
      }`,
    );
  }

  // "Paziente in visita" in segreteria legge doctors.last_patient: se il
  // medico non ha più nessun paziente in visita, il nome va azzerato.
  await run(
    `UPDATE d
        SET d.last_patient = NULL,
            d.updated_at = SYSUTCDATETIME()
       FROM dbo.doctors d
      WHERE d.last_patient IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
            FROM dbo.patients p
           WHERE p.assigned_doctor_id = d.id
             AND p.status = 'in_visita'
        )`,
  );

  return rows.length;
}

/**
 * Alle 20:15 svuota "Visite completate": elimina chi ha un prossimo
 * appuntamento, archivia per il follow-up chi non ne ha.
 */
export async function cleanupCompletedPatients(
  now: Date = new Date(),
  run: QueryRunner = query,
): Promise<CompletedCleanupResult> {
  if (!isCompletedCleanupTimeReached(now)) {
    return { deleted: 0, archived: 0 };
  }

  const today = todayInRome(now);
  const completed = await run<CompletedCandidate>(
    `SELECT p.id, p.full_name, p.tax_code, p.medistudio_patient_id,
            p.assigned_doctor_name, d.name AS doctor_name
       FROM dbo.patients p
       LEFT JOIN dbo.doctors d ON d.id = p.assigned_doctor_id
      WHERE p.status = 'completato'`,
  );
  if (completed.length === 0) {
    return { deleted: 0, archived: 0 };
  }

  const futureAppointments = await run<FutureAppointment>(
    `SELECT id, full_name, tax_code, medistudio_patient_id
       FROM dbo.patients
      WHERE status IN ('prenotato', 'in_attesa', 'in_visita')
        AND is_reminder = 0
        AND appointment_time IS NOT NULL
        AND CAST(appointment_time AS date) > @today`,
    { today },
  );

  const { toDelete, toArchive } = splitCompletedByNextAppointment(
    completed,
    futureAppointments,
  );

  for (const patient of toDelete) {
    await run(
      `DELETE FROM dbo.patients
        WHERE id = @id
          AND status = 'completato'`,
      { id: patient.id },
    );
  }

  for (const patient of toArchive) {
    let doctorName = patient.assigned_doctor_name || "N/A";
    if ((!doctorName || doctorName === "N/A") && patient.doctor_name) {
      doctorName = patient.doctor_name;
    }

    await run(
      `UPDATE dbo.patients
          SET status = 'in_archivio',
              last_visit_date = @last_visit_date,
              assigned_doctor_name = @doctor_name,
              medistudio_event = NULL,
              updated_at = SYSUTCDATETIME()
        WHERE id = @id
          AND status = 'completato'`,
      {
        id: patient.id,
        last_visit_date: today,
        doctor_name: doctorName,
      },
    );
  }

  if (toDelete.length > 0 || toArchive.length > 0) {
    console.log(
      `[DAY-ROLLOVER] Completati: ${toDelete.length} eliminati (prossimo appuntamento), ${toArchive.length} archiviati per follow-up`,
    );
  }

  return { deleted: toDelete.length, archived: toArchive.length };
}

/** Esegue le operazioni di chiusura giornata previste dall'orario corrente. */
export async function runDayRollover(
  now: Date = new Date(),
  run: QueryRunner = query,
): Promise<void> {
  await deactivateDoctorsForClosing(now, run);
  await closeStaleVisits(now, run);
  await cleanupCompletedPatients(now, run);
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await runDayRollover();
  } catch (err: any) {
    console.error("[DAY-ROLLOVER] Errore:", err?.message || err);
  } finally {
    running = false;
  }
}

export function startDayRollover(): void {
  if (timer) return;
  timer = setInterval(() => void tick(), POLL_MS);
  void tick();
  console.log(
    "[DAY-ROLLOVER] Avviato: medici disattivati e visite chiuse alle 19:50, pulizia completati alle 20:15 Europe/Rome",
  );
}

export function stopDayRollover(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
