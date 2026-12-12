#!/usr/bin/env node
/**
 * Migrazione una tantum Firestore -> AllMedDB.
 *
 * Collezioni migrate:
 *   admins              -> dbo.admins
 *   doctors             -> dbo.doctors
 *   doctor-list         -> dbo.doctor_list
 *   ticketTemplates/default -> dbo.ticket_templates (id = 1)
 *   patients            -> dbo.patients
 *   whatsapp_messages   -> dbo.whatsapp_messages
 *
 * Uso (dopo `npm run build` e dopo aver creato AllMedDB con lo schema):
 *   node scripts/migrate-firestore.js              # DRY-RUN: legge e valida, non scrive
 *   node scripts/migrate-firestore.js --inventory  # solo conteggi Firestore, senza DB
 *   node scripts/migrate-firestore.js --apply      # applica le scritture
 *
 * Credenziali Firestore: firebase-key.json nella root del backend,
 * src/firebase-key.json, /etc/secrets/firebase-key.json oppure
 * SERVICE_ACCOUNT_JSON. Le credenziali AllMedDB arrivano da DB_* (.env).
 *
 * Prima di --apply:
 *   1. ferma il backend su Render (niente scritture concorrenti su Firestore);
 *   2. fai un backup di AllMedDB;
 *   3. esegui prima il dry-run e controlla il riepilogo.
 *
 * La migrazione è idempotente: medici e pazienti già presenti (per nome,
 * rispettivamente nome + orario) vengono riusati; i messaggi WhatsApp già
 * presenti per short_hash vengono saltati.
 */

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  initializeApp,
  cert,
  getApp,
  getApps,
  deleteApp,
} = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const { query, queryOne, closePool } = require("../dist/db.js");
const { normalizeAppointmentTime, isUuid } = require("../dist/lib/dates.js");

const APPLY = process.argv.includes("--apply");
const INVENTORY = process.argv.includes("--inventory");
const DRY_RUN = !APPLY;

const ROLES = new Set(["admin", "segreteria", "medico", "sala-attesa"]);
const STATUSES = new Set([
  "prenotato",
  "in_attesa",
  "in_visita",
  "completato",
  "in_archivio",
]);

/* ── Utility ───────────────────────────────────────────────── */

function clip(value, max) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.length > max ? text.slice(0, max) : text;
}

function num(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function bit(value) {
  return value ? 1 : 0;
}

function toDate(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value.toDate === "function") return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === "number") return new Date(value);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toDateOnly(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value.toDate === "function") {
    return value.toDate().toISOString().slice(0, 10);
  }
  if (typeof value === "string") {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
    if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  }
  const parsed = toDate(value);
  return parsed ? parsed.toISOString().slice(0, 10) : null;
}

function parseLegacyAppointment(value) {
  const match =
    /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(
      value.trim(),
    );
  if (!match) return null;
  const [, day, month, year, hour, minute, second] = match;
  return `${year}-${month}-${day}T${hour || "00"}:${minute || "00"}:${
    second || "00"
  }`;
}

function toAppointment(value) {
  if (typeof value === "string") {
    return (
      normalizeAppointmentTime(value) || parseLegacyAppointment(value) || null
    );
  }
  const parsed = toDate(value);
  return parsed ? parsed.toISOString().slice(0, 19) : null;
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9\-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

function createStats() {
  return {
    read: 0,
    inserted: 0,
    updated: 0,
    reused: 0,
    skipped: 0,
    maxAssignedNumber: 0,
  };
}

function skip(collection, stats, reason, ref) {
  stats.skipped += 1;
  if (stats.skipped <= 15) {
    console.warn(`[SKIP] ${collection}: ${reason}${ref ? ` (${ref})` : ""}`);
  } else if (stats.skipped === 16) {
    console.warn(`[SKIP] ${collection}: altri scarti non mostrati...`);
  }
}

/* ── Firestore ─────────────────────────────────────────────── */

function loadServiceAccount() {
  const candidates = [
    "/etc/secrets/firebase-key.json",
    path.resolve(__dirname, "..", "firebase-key.json"),
    path.resolve(__dirname, "..", "src", "firebase-key.json"),
  ];

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      console.log(`[MIGRATE] Credenziali Firebase: ${file}`);
      return JSON.parse(fs.readFileSync(file, "utf8"));
    }
  }

  if (process.env.SERVICE_ACCOUNT_JSON) {
    console.log("[MIGRATE] Credenziali Firebase: SERVICE_ACCOUNT_JSON");
    return JSON.parse(process.env.SERVICE_ACCOUNT_JSON);
  }

  throw new Error(
    "Credenziali Firebase non trovate: metti firebase-key.json nella root " +
      "del backend oppure imposta SERVICE_ACCOUNT_JSON.",
  );
}

function initFirestore() {
  let app;
  if (getApps().length > 0) {
    app = getApp();
  } else {
    const serviceAccount = loadServiceAccount();
    console.log(
      `[MIGRATE] Progetto Firestore: ${
        serviceAccount.project_id ||
        process.env.FIREBASE_PROJECT_ID ||
        "(sconosciuto)"
      }`,
    );
    app = initializeApp({
      credential: cert(serviceAccount),
      projectId: process.env.FIREBASE_PROJECT_ID || undefined,
    });
  }
  return getFirestore(app);
}

async function readCollection(firestore, name) {
  const snapshot = await firestore.collection(name).get();
  return snapshot.docs.map((doc) => ({ _id: doc.id, ...doc.data() }));
}

async function inventory(firestore) {
  const collections = [
    "admins",
    "doctors",
    "doctor-list",
    "patients",
    "whatsapp_messages",
  ];

  console.log("\n=== Inventario Firestore ===");
  for (const name of collections) {
    const rows = await readCollection(firestore, name);
    console.log(`${name}: ${rows.length}`);
  }

  const ticket = await firestore
    .collection("ticketTemplates")
    .doc("default")
    .get();
  console.log(`ticketTemplates/default: ${ticket.exists ? 1 : 0}`);
}

/* ── AllMedDB ──────────────────────────────────────────────── */

async function checkDatabase() {
  const required = [
    "admins",
    "doctors",
    "doctor_list",
    "patients",
    "ticket_templates",
    "whatsapp_messages",
  ];
  const rows = await query(
    `SELECT name FROM sys.tables
      WHERE schema_id = SCHEMA_ID('dbo')
        AND name IN ('admins','doctors','doctor_list','patients','ticket_templates','whatsapp_messages')`,
  );
  const found = new Set(rows.map((row) => row.name));
  const missing = required.filter((name) => !found.has(name));

  if (missing.length > 0) {
    throw new Error(
      `Tabelle mancanti in AllMedDB: ${missing.join(", ")}. ` +
        "Esegui prima docs/db/allmed-schema.sql.",
    );
  }
}

async function nextAssignedNumber() {
  const row = await queryOne(`SELECT NEXT VALUE FOR dbo.PatientNumberSeq AS n`);
  return row.n;
}

async function findDoctorIdByName(name) {
  const clipped = clip(name, 200);
  if (!clipped) return null;
  const row = await queryOne(
    `SELECT TOP (1) id FROM dbo.doctors WHERE name = @name`,
    { name: clipped },
  );
  return row ? row.id : null;
}

async function migrateDoctors(firestore, stats) {
  const docs = await readCollection(firestore, "doctors");
  stats.read = docs.length;

  const map = new Map(); // id Firestore -> id AllMedDB
  const names = new Map(); // id Firestore -> nome
  const byName = new Map(); // nome -> id AllMedDB

  for (const doc of docs) {
    const name = clip(doc.name, 200);
    if (!name) {
      skip("doctors", stats, "nome mancante", doc._id);
      continue;
    }

    names.set(doc._id, name);

    const alreadyMapped = byName.get(name);
    if (alreadyMapped) {
      map.set(doc._id, alreadyMapped);
      stats.reused += 1;
      continue;
    }

    const existing = await queryOne(
      `SELECT TOP (1) id FROM dbo.doctors WHERE name = @name`,
      { name },
    );

    let id = existing ? existing.id : null;
    if (id) {
      stats.reused += 1;
    } else {
      id = crypto.randomUUID();
      if (APPLY) {
        await query(
          `INSERT INTO dbo.doctors (id, name, study, last_patient)
           VALUES (@id, @name, @study, @last_patient)`,
          {
            id,
            name,
            study: clip(doc.study, 50) || "N/A",
            last_patient: clip(doc.last_patient, 200),
          },
        );
      }
      stats.inserted += 1;
    }

    byName.set(name, id);
    map.set(doc._id, id);
  }

  return { map, names };
}

async function migrateDoctorList(firestore, stats) {
  const docs = await readCollection(firestore, "doctor-list");
  stats.read = docs.length;

  const seen = new Set();

  for (const doc of docs) {
    const name = clip(doc.name, 200);
    if (!name) {
      skip("doctor-list", stats, "nome mancante", doc._id);
      continue;
    }
    if (seen.has(name)) {
      stats.reused += 1;
      continue;
    }
    seen.add(name);

    const existing = await queryOne(
      `SELECT TOP (1) id FROM dbo.doctor_list WHERE name = @name`,
      { name },
    );
    if (existing) {
      stats.reused += 1;
      continue;
    }

    if (APPLY) {
      await query(`INSERT INTO dbo.doctor_list (name) VALUES (@name)`, {
        name,
      });
    }
    stats.inserted += 1;
  }
}

async function migrateAdmins(firestore, stats) {
  const docs = await readCollection(firestore, "admins");
  stats.read = docs.length;

  for (const doc of docs) {
    const username = clip(doc.username, 100);
    const passwordHash = clip(doc.password_hash || doc.password, 255);
    const role = clip(doc.role, 20);

    if (!username) {
      skip("admins", stats, "username mancante", doc._id);
      continue;
    }
    if (!passwordHash || !passwordHash.startsWith("$2")) {
      skip("admins", stats, "hash bcrypt mancante/non valido", doc._id);
      continue;
    }
    if (!ROLES.has(role)) {
      skip("admins", stats, `ruolo non valido "${role}"`, doc._id);
      continue;
    }

    const avatarUrl = clip(doc.avatarUrl || doc.avatar_url, 500);
    const existing = await queryOne(
      `SELECT id FROM dbo.admins WHERE username = @username`,
      { username },
    );

    if (existing) {
      if (APPLY) {
        await query(
          `UPDATE dbo.admins
              SET password_hash = @password_hash,
                  role = @role,
                  avatar_url = COALESCE(avatar_url, @avatar_url),
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`,
          {
            id: existing.id,
            password_hash: passwordHash,
            role,
            avatar_url: avatarUrl,
          },
        );
      }
      console.warn(
        `[MIGRATE] Admin "${username}" già presente: password e ruolo ` +
          `verranno sovrascritti da Firestore.`,
      );
      stats.updated += 1;
    } else {
      if (APPLY) {
        await query(
          `INSERT INTO dbo.admins (username, password_hash, role, avatar_url)
           VALUES (@username, @password_hash, @role, @avatar_url)`,
          {
            username,
            password_hash: passwordHash,
            role,
            avatar_url: avatarUrl,
          },
        );
      }
      stats.inserted += 1;
    }
  }
}

async function migrateTicketTemplate(firestore, stats) {
  const snapshot = await firestore
    .collection("ticketTemplates")
    .doc("default")
    .get();
  stats.read = snapshot.exists ? 1 : 0;

  if (!snapshot.exists) {
    skip("ticketTemplates", stats, "documento default assente");
    return;
  }

  const doc = snapshot.data();
  const styleJson =
    typeof doc.styleJson === "string"
      ? doc.styleJson
      : JSON.stringify(doc.styleJson || {});

  if (APPLY) {
    await query(
      `IF NOT EXISTS (SELECT 1 FROM dbo.ticket_templates WHERE id = 1)
         INSERT INTO dbo.ticket_templates (id) VALUES (1);`,
    );
    await query(
      `UPDATE dbo.ticket_templates
          SET header_image_url = @header_image_url,
              header_text = @header_text,
              footer_text = @footer_text,
              promo_html = @promo_html,
              style_json = @style_json,
              updated_at = SYSUTCDATETIME()
        WHERE id = 1`,
      {
        header_image_url: clip(doc.headerImageUrl, 2048) || "",
        header_text: String(doc.headerText || ""),
        footer_text: String(doc.footerText || ""),
        promo_html: String(doc.promoHtml || ""),
        style_json: styleJson,
      },
    );
  }

  stats.updated += 1;
}

async function migratePatients(firestore, doctorInfo, stats) {
  const docs = await readCollection(firestore, "patients");
  stats.read = docs.length;

  const map = new Map(); // id Firestore -> id AllMedDB

  for (const doc of docs) {
    const fullName = clip(doc.full_name, 200);
    const appointmentTime = toAppointment(doc.appointment_time);

    if (!fullName) {
      skip("patients", stats, "full_name mancante", doc._id);
      continue;
    }
    if (!appointmentTime) {
      skip("patients", stats, "appointment_time non valido", doc._id);
      continue;
    }

    const existing = await queryOne(
      `SELECT TOP (1) id
         FROM dbo.patients
        WHERE full_name = @full_name
          AND appointment_time = @appointment_time`,
      { full_name: fullName, appointment_time: appointmentTime },
    );

    if (existing) {
      map.set(doc._id, existing.id);
      stats.reused += 1;
      continue;
    }

    const oldDoctorId =
      typeof doc.assigned_doctor_id === "string"
        ? doc.assigned_doctor_id
        : null;
    let doctorId = oldDoctorId ? doctorInfo.map.get(oldDoctorId) : null;
    let doctorName =
      clip(doc.assigned_doctor_name, 200) ||
      (oldDoctorId ? doctorInfo.names.get(oldDoctorId) : null) ||
      null;

    if (!doctorId && doctorName) {
      doctorId = await findDoctorIdByName(doctorName);
    }
    if (!doctorName && doctorId) {
      const doctor = await queryOne(
        `SELECT name FROM dbo.doctors WHERE id = @id`,
        { id: doctorId },
      );
      doctorName = doctor ? doctor.name : null;
    }

    const originalNumber = num(doc.assigned_number);
    if (originalNumber && originalNumber > 0) {
      stats.maxAssignedNumber = Math.max(
        stats.maxAssignedNumber,
        originalNumber,
      );
    }

    let assignedNumber = originalNumber;
    if (!assignedNumber || assignedNumber <= 0) {
      assignedNumber = APPLY ? await nextAssignedNumber() : 0;
      if (assignedNumber > 0) {
        stats.maxAssignedNumber = Math.max(
          stats.maxAssignedNumber,
          assignedNumber,
        );
      }
    }

    const status = STATUSES.has(doc.status) ? doc.status : "prenotato";
    if (!STATUSES.has(doc.status)) {
      skip(
        "patients",
        stats,
        `status non valido "${doc.status}", uso "prenotato"`,
        doc._id,
      );
    }

    if (APPLY) {
      const id = crypto.randomUUID();
      await query(
        `INSERT INTO dbo.patients
           (id, assigned_number, full_name, appointment_time, appointment_end,
            status, assigned_doctor_name, assigned_doctor_id, phone,
            last_visit_date, tax_code, birth_date, service, study, notes,
            sms_optout, is_provisional, is_reminder,
            medistudio_appointment_id, medistudio_patient_id,
            medistudio_doctor_id, medistudio_status)
         VALUES
           (@id, @assigned_number, @full_name, @appointment_time, @appointment_end,
            @status, @assigned_doctor_name, @assigned_doctor_id, @phone,
            @last_visit_date, @tax_code, @birth_date, @service, @study, @notes,
            @sms_optout, @is_provisional, @is_reminder,
            @medistudio_appointment_id, @medistudio_patient_id,
            @medistudio_doctor_id, @medistudio_status)`,
        {
          id,
          assigned_number: assignedNumber,
          full_name: fullName,
          appointment_time: appointmentTime,
          appointment_end: toAppointment(doc.appointment_end),
          status,
          assigned_doctor_name: doctorName,
          assigned_doctor_id: doctorId,
          phone: clip(doc.phone, 50),
          last_visit_date: toDateOnly(doc.last_visit_date),
          tax_code: clip(doc.tax_code, 32),
          birth_date: toDateOnly(doc.birth_date),
          service: clip(doc.service, 500),
          study: clip(doc.study, 100),
          notes: clip(doc.notes, 2000),
          sms_optout: bit(doc.sms_optout),
          is_provisional: bit(doc.is_provisional),
          is_reminder: bit(doc.is_reminder),
          medistudio_appointment_id: num(doc.medistudio_appointment_id),
          medistudio_patient_id: num(doc.medistudio_patient_id),
          medistudio_doctor_id: num(doc.medistudio_doctor_id),
          medistudio_status: num(doc.medistudio_status),
        },
      );
      map.set(doc._id, id);
    } else {
      // In dry-run generiamo un id solo per mostrare la mappatura.
      map.set(doc._id, crypto.randomUUID());
    }

    stats.inserted += 1;
  }

  return map;
}

async function migrateWhatsapp(firestore, patientMap, stats) {
  const docs = await readCollection(firestore, "whatsapp_messages");
  stats.read = docs.length;

  const seenHashes = new Set();
  const knownPatientIds = new Set(
    (await query(`SELECT id FROM dbo.patients`)).map((row) => row.id),
  );

  for (const doc of docs) {
    const shortHash = clip(doc.short_hash, 64);
    if (!shortHash || !/^[a-f0-9]{8,64}$/i.test(shortHash)) {
      skip(
        "whatsapp_messages",
        stats,
        "short_hash mancante o non valido",
        doc._id,
      );
      continue;
    }

    const hashKey = shortHash.toLowerCase();
    if (seenHashes.has(hashKey)) {
      stats.reused += 1;
      continue;
    }
    seenHashes.add(hashKey);

    const existing = await queryOne(
      `SELECT id FROM dbo.whatsapp_messages WHERE short_hash = @short_hash`,
      { short_hash: shortHash },
    );
    if (existing) {
      stats.reused += 1;
      continue;
    }

    let patientId = null;
    if (doc.patient_id) {
      const mapped = patientMap.get(doc.patient_id);
      if (mapped) {
        patientId = mapped;
      } else if (
        isUuid(doc.patient_id) &&
        knownPatientIds.has(doc.patient_id)
      ) {
        patientId = doc.patient_id;
      }
    }

    const patientName = clip(doc.patient_name, 200) || "Paziente";
    const patientSlug =
      clip(doc.patient_slug, 200) || slugify(patientName) || "paziente";

    if (APPLY) {
      await query(
        `INSERT INTO dbo.whatsapp_messages
           (patient_id, patient_name, phone, chat_id, short_hash,
            patient_slug, sent_at, message_id, clicked_at, landing_link)
         VALUES
           (@patient_id, @patient_name, @phone, @chat_id, @short_hash,
            @patient_slug, @sent_at, @message_id, @clicked_at, @landing_link)`,
        {
          patient_id: patientId,
          patient_name: patientName,
          phone: clip(doc.phone, 50) || "",
          chat_id: clip(doc.chat_id, 60),
          short_hash: shortHash,
          patient_slug: patientSlug,
          sent_at: toDate(doc.sent_at) || new Date(),
          message_id: clip(doc.message_id, 200),
          clicked_at: toDate(doc.clicked_at),
          landing_link:
            clip(doc.landing_link, 2048) || "https://www.allmedfisio.it/",
        },
      );
      if (patientId) knownPatientIds.add(patientId);
    }

    stats.inserted += 1;
  }
}

async function reseedSequence(stats) {
  if (stats.maxAssignedNumber <= 0) {
    console.log("[MIGRATE] Sequenza: nessun numero di coda da riallineare.");
    return;
  }

  if (!APPLY) {
    console.log(
      `[MIGRATE] Sequenza: in apply verrebbe riallineata a ${
        stats.maxAssignedNumber + 1
      } (se necessario).`,
    );
    return;
  }

  await query(`
    DECLARE @max INT = (SELECT ISNULL(MAX(assigned_number), 0) FROM dbo.patients);
    DECLARE @current BIGINT = (
      SELECT CAST(current_value AS BIGINT)
        FROM sys.sequences
       WHERE name = 'PatientNumberSeq'
         AND schema_id = SCHEMA_ID('dbo')
    );
    IF @current IS NULL OR @max >= @current
    BEGIN
      DECLARE @sql NVARCHAR(MAX) =
        N'ALTER SEQUENCE dbo.PatientNumberSeq RESTART WITH ' +
        CAST(@max + 1 AS NVARCHAR(20));
      EXEC sp_executesql @sql;
    END
  `);

  console.log(
    `[MIGRATE] Sequenza riallineata a ${stats.maxAssignedNumber + 1} (se necessario).`,
  );
}

function printSummary(stats) {
  console.log("\n=== Riepilogo migrazione ===");
  for (const [name, value] of Object.entries(stats)) {
    console.log(
      `${name}: letti ${value.read}, inseriti ${value.inserted}, ` +
        `aggiornati ${value.updated}, riusati ${value.reused}, ` +
        `scartati ${value.skipped}`,
    );
  }
  console.log(
    APPLY
      ? "\nScritture APPLICATE su AllMedDB."
      : "\nDRY-RUN: nessuna scrittura. Usa --apply per applicare.",
  );
}

/* ── Main ──────────────────────────────────────────────────── */

async function main() {
  const firestore = initFirestore();

  if (INVENTORY) {
    await inventory(firestore);
    return;
  }

  await checkDatabase();

  if (APPLY) {
    console.warn(
      "\n[MIGRATE] APPLY: assicurati che il backend Render sia fermo e di " +
        "avere un backup di Firestore e AllMedDB.\n",
    );
  }

  const stats = {
    admins: createStats(),
    doctors: createStats(),
    "doctor-list": createStats(),
    "ticketTemplates/default": createStats(),
    patients: createStats(),
    whatsapp_messages: createStats(),
  };

  // Ordine obbligatorio per le foreign key:
  // medici -> pazienti -> messaggi WhatsApp.
  const doctorInfo = await migrateDoctors(firestore, stats.doctors);
  await migrateDoctorList(firestore, stats["doctor-list"]);
  await migrateAdmins(firestore, stats.admins);
  await migrateTicketTemplate(firestore, stats["ticketTemplates/default"]);

  const patientMap = await migratePatients(
    firestore,
    doctorInfo,
    stats.patients,
  );

  await migrateWhatsapp(firestore, patientMap, stats.whatsapp_messages);
  await reseedSequence(stats.patients);

  printSummary(stats);
}

main()
  .catch((err) => {
    console.error("\n[MIGRATE] Errore:", err?.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      for (const app of getApps()) {
        await deleteApp(app);
      }
    } catch {
      // Chiudere l'app Firebase è best-effort.
    }
    await closePool();
  });
