import crypto from "crypto";
import { query } from "../db";
import { isUuid } from "./dates";

/**
 * Invio della richiesta di recensione WhatsApp (condiviso tra l'invio manuale
 * e lo scheduler automatico). Costruisce il messaggio, chiama OpenWA, salva il
 * tracciamento e marca `patients.whatsapp_sent_at` (icona verde in segreteria).
 */

const OPENWA_URL = process.env.OPENWA_API_URL || "http://localhost:2785/api";
const OPENWA_KEY = process.env.OPENWA_API_KEY || "";
const SESSION_ID = process.env.OPENWA_SESSION_ID || "";

const TRACKING_URL = (
  process.env.PUBLIC_TRACKING_BASE_URL ||
  process.env.BACKEND_PUBLIC_URL ||
  "http://localhost:5000"
).replace(/\/+$/, "");

export interface SendResult {
  ok: boolean;
  shortHash?: string;
  patientSlug?: string;
  messageId?: string | null;
  error?: string;
}

/** Pulisce il numero e restituisce il chatId `39XXXXXXXXXX@c.us`, o null. */
function normalizeChatId(phone: string): string | null {
  let clean = phone.replace(/[+\s\-()]/g, "").replace(/^0+/, "");
  if (clean.startsWith("00")) clean = clean.slice(2);
  if (!clean.startsWith("39")) clean = "39" + clean;
  const digits = clean.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15 || digits !== clean) {
    return null;
  }
  return `${digits}@c.us`;
}

function cleanPatientName(name: string): string {
  return name.replace(/\s*\(\d{2}\/\d{2}\/\d{4}\)\s*$/, "").trim();
}

export async function sendReviewMessage(
  patient: { id: string; full_name: string; phone: string },
  landingLink?: string,
): Promise<SendResult> {
  const chatId = normalizeChatId(patient.phone);
  if (!chatId) {
    return { ok: false, error: "Numero di telefono non valido" };
  }
  if (!OPENWA_KEY || !SESSION_ID) {
    return { ok: false, error: "OpenWA non configurato" };
  }

  const cleanName = cleanPatientName(patient.full_name);
  const finalLandingLink =
    landingLink && landingLink.length > 0
      ? landingLink
      : `https://www.allmedfisio.it/recensione/?n=${encodeURIComponent(cleanName)}`;

  const patientSlug =
    cleanName
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9\-]/g, "")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "paziente";
  const shortHash = crypto.randomBytes(8).toString("hex");
  const trackingLink = `${TRACKING_URL}/r/${patientSlug}/${shortHash}`;

  const message = [
    `\u{1F44B} *Gentile ${cleanName}*,`,
    ``,
    `grazie per aver scelto *ALLMEDfisio* per la tua salute`,
    ``,
    `Ci farebbe molto piacere conoscere la tua opinione sull’esperienza nel nostro centro.`,
    ``,
    `Puoi lasciare una recensione qui: \u{1F447}`,
    `${trackingLink}`,
    ``,
    `Il tuo feedback ci aiuta a migliorare ogni giorno. A presto! \u{1F64F}`,
  ].join("\n");

  try {
    const response = await fetch(
      `${OPENWA_URL}/sessions/${SESSION_ID}/messages/send-text`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": OPENWA_KEY,
        },
        body: JSON.stringify({ chatId, text: message }),
      },
    );
    if (!response.ok) {
      return { ok: false, error: `OpenWA ha risposto ${response.status}` };
    }
    const result = await response.json();
    const messageId = result.id != null ? String(result.id) : null;

    try {
      await query(
        `INSERT INTO dbo.whatsapp_messages
           (patient_id, patient_name, phone, chat_id, short_hash,
            patient_slug, message_id, landing_link)
         VALUES
           (@patient_id, @patient_name, @phone, @chat_id, @short_hash,
            @patient_slug, @message_id, @landing_link)`,
        {
          patient_id: isUuid(patient.id) ? patient.id : null,
          patient_name: patient.full_name,
          phone: patient.phone,
          chat_id: chatId,
          short_hash: shortHash,
          patient_slug: patientSlug,
          message_id: messageId,
          landing_link: finalLandingLink,
        },
      );
    } catch (dbErr: any) {
      console.error("⚠️ Errore salvataggio tracciamento:", dbErr?.message);
    }

    await query(
      `UPDATE dbo.patients
          SET whatsapp_sent_at = SYSUTCDATETIME(),
              updated_at = SYSUTCDATETIME()
        WHERE id = @id`,
      { id: patient.id },
    );

    return { ok: true, shortHash, patientSlug, messageId };
  } catch (error: any) {
    return { ok: false, error: error?.message };
  }
}
