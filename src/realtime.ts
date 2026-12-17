import { Server } from "socket.io";
import { query } from "./db";
import {
  DoctorDto,
  DoctorRow,
  mapDoctor,
  mapPatient,
  PatientDto,
  PatientRow,
} from "./lib/rows";

/**
 * Realtime su SQL Server.
 *
 * Firestore spingeva le modifiche; SQL no. Qui un polling leggero
 * (default 2 s) confronta lo snapshot precedente e emette solo i diff,
 * mantenendo gli stessi eventi Socket.IO del frontend:
 *   patientsSnapshot / patientChanged / patientRemoved
 *   doctorsSnapshot / salaSnapshot / studioSnapshot
 *
 * Le route scrivono direttamente su SQL; il poll successivo propaga.
 */

let patients: PatientDto[] = [];
let doctors: DoctorDto[] = [];
let patientsInitialSnapshotHandled = false;
let doctorsInitialSnapshotHandled = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let polling = false;
let lastPollErrorLog = 0;

const ACTIVE_STATUSES = ["in_attesa", "in_visita"];

export function getPatientsSnapshot(): PatientDto[] {
  return patients;
}

/**
 * Snapshot medici inviato ai client: solo i campi necessari alla UI.
 * `last_patient` è un nome di paziente: viaggia unicamente verso admin e
 * segreteria, che lo mostrano nella schermata operativa.
 */
export function getDoctorsSnapshot(includeLastPatient = false) {
  return doctors.map((doctor) => {
    const base = {
      id: doctor.id,
      name: doctor.name,
      study: doctor.study,
      manual: doctor.manual,
    };
    if (!includeLastPatient) {
      return base;
    }
    return {
      ...base,
      last_patient: doctor.last_patient ?? null,
    };
  });
}

/** Ruoli che possono vedere il nome dell'ultimo paziente chiamato. */
export function canSeeLastPatient(role: string): boolean {
  return role === "admin" || role === "segreteria";
}

/** Payload minimo per la sala d'attesa: nessun nome, telefono o altro dato personale. */
export function getSalaSnapshot() {
  return patients
    .filter((patient) => ACTIVE_STATUSES.includes(patient.status))
    .map((patient) => ({
      id: patient.id,
      assigned_number: patient.assigned_number ?? null,
      assigned_doctor_id: patient.assigned_doctor_id ?? null,
      status: patient.status,
      appointment_time: patient.appointment_time ?? null,
    }));
}

/** "Studio 3" -> "3": chiave stabile per le stanze Socket.IO. */
export function normalizeStudyKey(value: unknown): string {
  return String(value ?? "")
    .replace(/^Studio\s*/i, "")
    .trim();
}

/** Payload di uno studio: solo i pazienti attivi dei medici di quello studio. */
export function getStudioSnapshot(study: string) {
  const key = normalizeStudyKey(study);
  const doctorIds = new Set(
    doctors
      .filter((doctor) => normalizeStudyKey(doctor.study) === key)
      .map((doctor) => doctor.id),
  );

  return patients
    .filter(
      (patient) =>
        patient.assigned_doctor_id &&
        doctorIds.has(patient.assigned_doctor_id) &&
        ACTIVE_STATUSES.includes(patient.status),
    )
    .map((patient) => ({
      id: patient.id,
      full_name: patient.full_name,
      assigned_number: patient.assigned_number ?? null,
      assigned_doctor_id: patient.assigned_doctor_id,
      status: patient.status,
      appointment_time: patient.appointment_time ?? null,
      service: patient.service ?? null,
      notes: patient.notes ?? null,
    }));
}

function publishStudioSnapshots(io: Server): void {
  const studies = new Set(
    doctors.map((doctor) => normalizeStudyKey(doctor.study)),
  );
  studies.forEach((study) => {
    if (!study) return;
    io.to(`studio-${study}`).emit("studioSnapshot", getStudioSnapshot(study));
  });
}

function publishSalaSnapshot(io: Server): void {
  io.to("sala-attesa").emit("salaSnapshot", getSalaSnapshot());
}

/**
 * `doctorsSnapshot` è per-socket: il payload completo (con `last_patient`)
 * va solo ad admin e segreteria, gli altri ruoli ricevono la versione minima.
 */
function publishDoctorsSnapshot(io: Server): void {
  io.sockets.sockets.forEach((socket) => {
    const role = String(socket.data?.role ?? "");
    socket.emit("doctorsSnapshot", getDoctorsSnapshot(canSeeLastPatient(role)));
  });
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function pollDoctors(io: Server): Promise<void> {
  const rows = await query<DoctorRow>(
    `SELECT d.id, d.name, d.study, d.last_patient, d.manual
       FROM dbo.doctors d
       LEFT JOIN dbo.medistudio_doctors m
         ON m.medistudio_doctor_id = d.medistudio_doctor_id
      WHERE (d.medistudio_doctor_id IS NULL
             OR (m.obsoleto = 0 AND m.nascosto_agenda = 0))
        AND d.active = 1
      ORDER BY d.created_at ASC, d.id ASC`,
  );
  const next = rows.map(mapDoctor);

  const previousById = new Map(doctors.map((doctor) => [doctor.id, doctor]));
  const nextById = new Map(next.map((doctor) => [doctor.id, doctor]));

  let changed = !doctorsInitialSnapshotHandled;
  for (const doctor of next) {
    const previous = previousById.get(doctor.id);
    if (!previous || !sameJson(previous, doctor)) {
      changed = true;
      break;
    }
  }
  if (!changed && previousById.size !== nextById.size) {
    changed = true;
  }

  doctors = next;
  doctorsInitialSnapshotHandled = true;

  if (changed) {
    publishDoctorsSnapshot(io);
    publishSalaSnapshot(io);
    publishStudioSnapshots(io);
  }
}

async function pollPatients(io: Server): Promise<void> {
  const rows = await query<PatientRow>(
    `SELECT id, assigned_number, full_name, appointment_time, appointment_end,
            status, assigned_doctor_name, assigned_doctor_id, phone,
            last_visit_date, tax_code, birth_date, service, study, notes,
            sms_optout, is_provisional, is_reminder,
            medistudio_appointment_id, medistudio_patient_id,
            medistudio_doctor_id, medistudio_status, medistudio_event,
            whatsapp_sent_at, updated_at
       FROM dbo.patients
      ORDER BY assigned_number ASC, appointment_time ASC`,
  );
  const next = rows.map(mapPatient);

  const isInitialSnapshot = !patientsInitialSnapshotHandled;
  let changed = isInitialSnapshot;

  if (isInitialSnapshot) {
    patientsInitialSnapshotHandled = true;
    io.to("segreteria").emit("patientsSnapshot", next);
  } else {
    const previousById = new Map(
      patients.map((patient) => [patient.id, patient]),
    );

    for (const patient of next) {
      const previous = previousById.get(patient.id);
      if (!previous || !sameJson(previous, patient)) {
        changed = true;
        io.to("segreteria").emit("patientChanged", patient);
      }
    }

    const nextIds = new Set(next.map((patient) => patient.id));
    for (const previous of patients) {
      if (!nextIds.has(previous.id)) {
        changed = true;
        io.to("segreteria").emit("patientRemoved", { id: previous.id });
      }
    }
  }

  patients = next;

  if (changed) {
    publishSalaSnapshot(io);
    publishStudioSnapshots(io);
  }
}

/**
 * Avvia il polling. Il primo ciclo parte subito, così i client che si
 * collegano trovano gli snapshot già popolati.
 */
export function initRealtime(io: Server): void {
  const intervalMs = Number(process.env.REALTIME_POLL_MS) || 2000;

  const tick = async (): Promise<void> => {
    if (polling) return;
    polling = true;

    try {
      await pollDoctors(io);
      await pollPatients(io);
    } catch (err: any) {
      // Se SQL Server non è raggiungibile non intasiamo i log ogni 2 s.
      const now = Date.now();
      if (now - lastPollErrorLog > 60_000) {
        lastPollErrorLog = now;
        console.error("[REALTIME] Errore polling:", err?.message || err);
      }
    } finally {
      polling = false;
    }
  };

  void tick();
  pollTimer = setInterval(tick, intervalMs);
  console.log(`[REALTIME] Polling SQL ogni ${intervalMs} ms`);
}

/** Ferma il polling (shutdown). */
export function stopRealtime(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
