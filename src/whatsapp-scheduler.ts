import { query } from "./db";
import { COMPLETED_CLEANUP_MINUTES, romeMinutesOfDay } from "./lib/dates";
import { sendReviewMessage } from "./lib/whatsapp-sender";

/**
 * Scheduler dell'invio recensioni WhatsApp.
 *
 * Quando un paziente passa a `completato`, dopo 10 minuti (per lasciargli il
 * tempo di uscire dallo studio) viene inviata la richiesta di recensione. Il
 * controllo avviene lato database, così un riavvio del servizio non perde gli
 * invii in coda. A invio riuscito viene impostato `patients.whatsapp_sent_at`.
 *
 * Gli invii partono solo tra le 08:00 e le 20:15 (Europe/Rome). I medici e
 * l'ultima visita vengono chiusi alle 19:50, quindi l'ultimo paziente della
 * giornata riceve la richiesta intorno alle 20:00, prima che il telefono possa
 * essere spento. Dalle 20:15 i pazienti `completato` vengono eliminati o
 * archiviati da `day-rollover.ts`. Dopo le 20:15 si riprende la mattina alle
 * 08:00.
 *
 * Sono esclusi: pazienti senza telefono, con opt-out (diniegoSMS), provvisori
 * e promemoria. Dopo 3 tentativi falliti si smette di riprovare.
 */

const DELAY_MINUTES = 10;
const MAX_ATTEMPTS = 3;
const POLL_MS = 30_000;

const SEND_FROM_MINUTES = 8 * 60; // 08:00
const SEND_TO_MINUTES = COMPLETED_CLEANUP_MINUTES; // 20:15 (esclusa: pulizia completati)

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

function isSendWindow(now: Date = new Date()): boolean {
  const minutes = romeMinutesOfDay(now);
  return minutes >= SEND_FROM_MINUTES && minutes < SEND_TO_MINUTES;
}

interface DuePatient {
  id: string;
  full_name: string;
  phone: string;
}

async function tick(): Promise<void> {
  if (running) return;
  if (!isSendWindow()) return;
  running = true;
  try {
    const due = await query<DuePatient>(
      `SELECT id, full_name, phone
         FROM dbo.patients
        WHERE status = 'completato'
          AND completed_at IS NOT NULL
          AND completed_at <= DATEADD(minute, -${DELAY_MINUTES}, SYSUTCDATETIME())
          AND whatsapp_sent_at IS NULL
          AND whatsapp_attempts < @max
          AND phone IS NOT NULL
          AND sms_optout = 0
          AND is_provisional = 0
          AND is_reminder = 0`,
      { max: MAX_ATTEMPTS },
    );

    for (const patient of due) {
      const result = await sendReviewMessage(patient);
      if (result.ok) {
        console.log(`[WA-SCHED] Recensione inviata a ${patient.full_name}`);
      } else {
        console.warn(
          `[WA-SCHED] Invio fallito per ${patient.full_name}: ${result.error}`,
        );
        await query(
          `UPDATE dbo.patients
              SET whatsapp_attempts = whatsapp_attempts + 1,
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`,
          { id: patient.id },
        );
      }
    }
  } catch (err: any) {
    console.error("[WA-SCHED] Errore scheduler:", err?.message || err);
  } finally {
    running = false;
  }
}

export function startWhatsappScheduler(): void {
  if (timer) return;
  timer = setInterval(() => void tick(), POLL_MS);
  void tick();
  console.log(
    `[WA-SCHED] Avviato: invio recensioni ${DELAY_MINUTES} min dopo il completamento, fascia 08:00-20:15 Europe/Rome`,
  );
}

export function stopWhatsappScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
