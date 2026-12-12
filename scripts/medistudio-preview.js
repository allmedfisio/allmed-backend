#!/usr/bin/env node
/**
 * Anteprima sync agenda Medistudio -> AllMed.
 *
 * SOLA LETTURA: si connette a stMedicoDB, legge gli appuntamenti e mostra
 * come verrebbero mappati sui campi di dbo.patients. NON scrive nulla,
 * né su Medistudio né su AllMed.
 *
 * Uso (dalla cartella allmed-manager-backend):
 *   $env:MEDISTUDIO_PASSWORD = '...'
 *   node scripts/medistudio-preview.js
 *   node scripts/medistudio-preview.js --from=2026-11-23 --to=2026-11-27
 *   node scripts/medistudio-preview.js --limit=20 --json
 *   node scripts/medistudio-preview.js --status=1,2   (solo diagnostica)
 *
 * Importa TUTTE le righe dell'agenda: i promemoria/blocchi e i nomi senza
 * anagrafica diventano pazienti provvisori (is_provisional = 1, is_reminder
 * per i blocchi). La segreteria li elimina dal gestionale se non servono.
 *
 * Variabili (default tra parentesi):
 *   MEDISTUDIO_SERVER   (100.86.232.104)
 *   MEDISTUDIO_PORT     (50484)
 *   MEDISTUDIO_DB       (stMedicoDB)
 *   MEDISTUDIO_USER     (stmedico_ro)
 *   MEDISTUDIO_PASSWORD (obbligatoria)
 *
 * `mssql` è già tra le dipendenze del backend: non serve NODE_PATH.
 */

require("dotenv").config();
const sql = require("mssql");

/* ── Argomenti ─────────────────────────────────────────────── */
function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function todayRome() {
  // "sv-SE" produce YYYY-MM-DD
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Rome" }).format(
    new Date(),
  );
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const FROM = arg("from", todayRome());
const TO = arg("to", addDays(FROM, 7));
const STATUS_ARG = arg("status", "all");
const STATUSES =
  STATUS_ARG === "all"
    ? null
    : STATUS_ARG.split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n));
const LIMIT = Number(arg("limit", 25));
const AS_JSON = process.argv.includes("--json");

/* ── Connessione ───────────────────────────────────────────── */
const config = {
  server: process.env.MEDISTUDIO_SERVER || "100.86.232.104",
  port: Number(process.env.MEDISTUDIO_PORT || 50484),
  database: process.env.MEDISTUDIO_DB || "stMedicoDB",
  user: process.env.MEDISTUDIO_USER || "stmedico_ro",
  password: process.env.MEDISTUDIO_PASSWORD,
  options: { encrypt: false, trustServerCertificate: true },
  connectionTimeout: 15000,
  requestTimeout: 60000,
};

if (!config.password) {
  console.error("ERRORE: impostare MEDISTUDIO_PASSWORD.");
  process.exit(1);
}

/* ── Helper fuso orario ────────────────────────────────────── */
// Le date di SQL Server sono ora locale senza fuso. Il driver restituisce
// Date con componenti UTC = ora locale: si usa il prefisso ISO, senza conversioni.
function wallClock(value) {
  if (!value) return null;
  // "YYYY-MM-DDTHH:mm:ss", ora locale senza fuso (formato atteso dal frontend)
  return new Date(value).toISOString().slice(0, 19);
}

function displayTime(value) {
  return value ? value.replace("T", " ") : "";
}

function wallDate(value) {
  if (!value) return null;
  return new Date(value).toISOString().slice(0, 10);
}

function clean(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s.length ? s : null;
}

// Blocchi/note che non sono nomi di paziente.
const NON_NAME =
  /\b(chiusura|ferie|pausa|festa|festivo|riunione|corso|formazione|manutenzione|vacanza|assenza|permesso|inventario|magazzino|visita|controllo|seduta|appuntamento)\b/i;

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
  // Capitalizza le parole minuscole: "boccasso emma" -> "Boccasso Emma".
  s = s.replace(
    /(^|[\s'’])([a-zà-öø-ÿ]+)/g,
    (_, sep, word) => sep + word.charAt(0).toUpperCase() + word.slice(1),
  );
  return s;
}

// Un soggetto è un nome se non è un blocco '*' e non sembra una nota.
function looksLikeName(subject) {
  const s = String(subject || "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.startsWith("*")) return false;
  if (s.length < 2) return false;
  if (!/[a-zà-öø-ÿ]/i.test(s)) return false;
  if (NON_NAME.test(s)) return false;
  return true;
}

/* ── Mapping Medistudio -> dbo.patients ────────────────────── */
function toAllMed(row, provisional = false, reminder = false) {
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
    medistudio_status: row.Status ?? null,
    medistudio_appointment_id: row.UniqueID,
    medistudio_patient_id: provisional ? null : row.idPaziente,
    medistudio_doctor_id: row.medicoId ?? null,
  };
}

/* ── Query ─────────────────────────────────────────────────── */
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

(async () => {
  const pool = await sql.connect(config);

  const request = pool.request();
  request.input("from", sql.VarChar(10), FROM);
  request.input("to", sql.VarChar(10), TO);

  const result = await request.query(QUERY);
  await pool.close();

  const mapped = [];
  const stats = {
    registered: 0,
    provisional: 0,
    reminders: 0,
    statusEscluso: 0,
  };
  let noPatient = 0;
  const statusCount = {};

  for (const row of result.recordset) {
    statusCount[row.Status] = (statusCount[row.Status] || 0) + 1;
    const hasPatient = row.idPaziente !== null && row.idPaziente !== undefined;
    if (!hasPatient) noPatient++;

    if (STATUSES && !STATUSES.includes(row.Status)) {
      stats.statusEscluso++;
      continue;
    }
    if (hasPatient) {
      mapped.push(toAllMed(row, false, false));
      stats.registered++;
      continue;
    }

    const reminder = !looksLikeName(row.Subject);
    mapped.push(toAllMed(row, true, reminder));
    stats.provisional++;
    if (reminder) stats.reminders++;
  }

  if (AS_JSON) {
    console.log(
      JSON.stringify(
        {
          from: FROM,
          to: TO,
          statuses: STATUSES || "all",
          mapped,
          stats,
          noPatient,
          statusCount,
        },
        null,
        2,
      ),
    );
    return;
  }

  const statusLabel = STATUSES ? STATUSES.join(", ") : "tutti";
  console.log(`\nAgenda Medistudio ${FROM} -> ${TO}  (Status: ${statusLabel})`);
  console.log(
    `Lette ${result.recordset.length} righe | mappate ${mapped.length} | scartate ${result.recordset.length - mapped.length}`,
  );
  console.log(
    `  registrati: ${stats.registered} | provvisori: ${stats.provisional} (di cui promemoria/blocchi: ${stats.reminders})`,
  );
  console.log(
    `  status escluso: ${stats.statusEscluso} | righe senza paziente: ${noPatient}`,
  );
  console.log(`  distribuzione Status: ${JSON.stringify(statusCount)}\n`);

  const preview = mapped.slice(0, LIMIT);
  if (preview.length) {
    const widths = [16, 26, 24, 30, 14];
    const header = [
      "appointment_time",
      "full_name",
      "doctor",
      "service",
      "phone",
    ];
    console.log(header.map((h, i) => h.padEnd(widths[i])).join(" "));
    console.log(widths.map((w) => "-".repeat(w)).join(" "));
    for (const p of preview) {
      const cells = [
        displayTime(p.appointment_time),
        (p.is_reminder ? "** " : p.is_provisional ? "* " : "") +
          (p.full_name || ""),
        p.assigned_doctor_name || "",
        p.service || "",
        p.phone || "",
      ];
      console.log(
        cells
          .map((c, i) => String(c).slice(0, widths[i]).padEnd(widths[i]))
          .join(" "),
      );
    }
    if (mapped.length > preview.length) {
      console.log(
        `... e altri ${mapped.length - preview.length} (usa --limit= per vederli)`,
      );
    }
    if (mapped.some((p) => p.is_provisional)) {
      console.log(
        "* = provvisorio (senza anagrafica)   ** = promemoria/blocco",
      );
    }
  }

  console.log("\nNessuna scrittura eseguita: anteprima di sola lettura.");
})().catch((err) => {
  console.error("ERR", err.message);
  process.exit(1);
});
