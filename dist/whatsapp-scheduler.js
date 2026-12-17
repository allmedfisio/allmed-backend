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
const day_rollover_1 = require("./day-rollover");
/**
 * Scheduler dell'invio recensioni WhatsApp.
 *
 * Quando un paziente passa a `completato`, dopo 10 minuti (per lasciargli il
 * tempo di uscire dallo studio) viene inviata la richiesta di recensione. Il
 * controllo avviene lato database, così un riavvio del servizio non perde gli
 * invii in coda. A invio riuscito viene impostato `patients.whatsapp_sent_at`.
 *
 * Gli invii partono solo tra le 08:00 e le 20:15 (Europe/Rome). Alle 20:15,
 * ora di chiusura giornata, viene chiusa l'eventuale visita ancora in corso
 * (`runDayRollover`) e inviato subito l'ultimo blocco di messaggi in coda,
 * senza attendere i 10 minuti. Dopo le 20:15 si riprende la mattina alle 08:00.
 *
 * Sono esclusi: pazienti senza telefono, con opt-out (diniegoSMS), provvisori
 * e promemoria. Dopo 3 tentativi falliti si smette di riprovare.
 */
const DELAY_MINUTES = 10;
const MAX_ATTEMPTS = 3;
const POLL_MS = 30000;
const SEND_FROM_MINUTES = 8 * 60; // 08:00
const SEND_TO_MINUTES = dates_1.CLINIC_CLOSING_MINUTES + 1; // 20:15:59
let timer = null;
let running = false;
function sendMode(now = new Date()) {
    const minutes = (0, dates_1.romeMinutesOfDay)(now);
    if (minutes < SEND_FROM_MINUTES || minutes >= SEND_TO_MINUTES)
        return "off";
    return minutes >= dates_1.CLINIC_CLOSING_MINUTES ? "closing" : "normal";
}
function tick() {
    return __awaiter(this, void 0, void 0, function* () {
        if (running)
            return;
        const mode = sendMode();
        if (mode === "off")
            return;
        running = true;
        try {
            // Alle 20:15 assicura che l'ultima visita sia già completata prima di
            // selezionare i messaggi da inviare.
            if (mode === "closing") {
                yield (0, day_rollover_1.runDayRollover)();
            }
            const due = yield (0, db_1.query)(mode === "closing"
                ? `SELECT id, full_name, phone
             FROM dbo.patients
            WHERE status = 'completato'
              AND completed_at IS NOT NULL
              AND whatsapp_sent_at IS NULL
              AND whatsapp_attempts < @max
              AND phone IS NOT NULL
              AND sms_optout = 0
              AND is_provisional = 0
              AND is_reminder = 0`
                : `SELECT id, full_name, phone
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
    console.log(`[WA-SCHED] Avviato: invio recensioni ${DELAY_MINUTES} min dopo il completamento, fascia 08:00-20:15 Europe/Rome (ultimo invio alle 20:15)`);
}
function stopWhatsappScheduler() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}
