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
exports.startWhatsappScheduler = startWhatsappScheduler;
exports.stopWhatsappScheduler = stopWhatsappScheduler;
const db_1 = require("./db");
const dates_1 = require("./lib/dates");
const whatsapp_sender_1 = require("./lib/whatsapp-sender");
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
const POLL_MS = 30000;
const SEND_FROM_MINUTES = 8 * 60; // 08:00
const SEND_TO_MINUTES = dates_1.COMPLETED_CLEANUP_MINUTES; // 20:15 (esclusa: pulizia completati)
let timer = null;
let running = false;
function isSendWindow(now = new Date()) {
    const minutes = (0, dates_1.romeMinutesOfDay)(now);
    return minutes >= SEND_FROM_MINUTES && minutes < SEND_TO_MINUTES;
}
function tick() {
    return __awaiter(this, void 0, void 0, function* () {
        if (running)
            return;
        if (!isSendWindow())
            return;
        running = true;
        try {
            const due = yield (0, db_1.query)(`SELECT id, full_name, phone
         FROM dbo.patients
        WHERE status = 'completato'
          AND completed_at IS NOT NULL
          AND completed_at <= DATEADD(minute, -${DELAY_MINUTES}, SYSUTCDATETIME())
          AND whatsapp_sent_at IS NULL
          AND whatsapp_attempts < @max
          AND phone IS NOT NULL
          AND sms_optout = 0
          AND is_provisional = 0
          AND is_reminder = 0`, { max: MAX_ATTEMPTS });
            for (const patient of due) {
                const result = yield (0, whatsapp_sender_1.sendReviewMessage)(patient);
                if (result.ok) {
                    console.log(`[WA-SCHED] Recensione inviata a ${patient.full_name}`);
                }
                else {
                    console.warn(`[WA-SCHED] Invio fallito per ${patient.full_name}: ${result.error}`);
                    yield (0, db_1.query)(`UPDATE dbo.patients
              SET whatsapp_attempts = whatsapp_attempts + 1,
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`, { id: patient.id });
                }
            }
        }
        catch (err) {
            console.error("[WA-SCHED] Errore scheduler:", (err === null || err === void 0 ? void 0 : err.message) || err);
        }
        finally {
            running = false;
        }
    });
}
function startWhatsappScheduler() {
    if (timer)
        return;
    timer = setInterval(() => void tick(), POLL_MS);
    void tick();
    console.log(`[WA-SCHED] Avviato: invio recensioni ${DELAY_MINUTES} min dopo il completamento, fascia 08:00-20:15 Europe/Rome`);
}
function stopWhatsappScheduler() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}
