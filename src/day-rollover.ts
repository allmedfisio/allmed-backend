import { query } from "./db";
import { isClosingTimeReached, todayInRome } from "./lib/dates";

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

const POLL_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export async function deactivateDoctorsForClosing(
  now: Date = new Date(),
): Promise<number> {
  if (!isClosingTimeReached(now)) return 0;
  const rows = await query<{ id: string }>(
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
): Promise<number> {
  const today = todayInRome(now);
  const afterClose = isClosingTimeReached(now);
  const rows = await query<{ id: string }>(
    afterClose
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
      `[DAY-ROLLOVER] Chiusi ${rows.length} pazienti rimasti in visita${afterClose ? " (chiusura giornata)" : " da un giorno precedente"}`,
    );
  }

  // "Paziente in visita" in segreteria legge doctors.last_patient: se il
  // medico non ha più nessun paziente in visita, il nome va azzerato.
  await query(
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

/** Esegue entrambe le operazioni di chiusura giornata. */
export async function runDayRollover(now: Date = new Date()): Promise<void> {
  await deactivateDoctorsForClosing(now);
  await closeStaleVisits(now);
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
    "[DAY-ROLLOVER] Avviato: disattivazione medici e chiusura visite alle 20:15 Europe/Rome",
  );
}

export function stopDayRollover(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
