import { Server } from "socket.io";
import { db } from "./firebase";

type Dict = Record<string, any>;
type PatientDoc = Dict & { id: string };
type DoctorDoc = Dict & { id: string };

let patients: PatientDoc[] = [];
let doctors: DoctorDoc[] = [];
let patientsInitialSnapshotHandled = false;

const ACTIVE_STATUSES = ["in_attesa", "in_visita"];

export function getPatientsSnapshot(): PatientDoc[] {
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

/** Payload di uno studio: solo i pazienti attivi dei medici di quello studio. */
export function getStudioSnapshot(study: string) {
  const doctorIds = new Set(
    doctors
      .filter((doctor) => String(doctor.study) === study)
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
    }));
}

function publishStudioSnapshots(io: Server): void {
  const studies = new Set(doctors.map((doctor) => String(doctor.study)));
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

/**
 * Unico punto che legge Firestore e pubblica i dati in tempo reale.
 * Le route non emettono più eventi con dati dei pazienti: qui si decide
 * esattamente quale payload arriva a ciascuna stanza.
 */
export function initRealtime(io: Server): void {
  const waitingQuery = db
    .collection("patients")
    .where("status", "in", [
      "prenotato",
      "in_attesa",
      "in_visita",
      "completato",
      "in_archivio",
    ])
    .orderBy("assigned_number");

  waitingQuery.onSnapshot(
    (snapshot) => {
      const isInitialSnapshot = !patientsInitialSnapshotHandled;
      patientsInitialSnapshotHandled = true;
      patients = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));

      if (isInitialSnapshot) {
        io.to("segreteria").emit("patientsSnapshot", patients);
      } else {
        snapshot.docChanges().forEach((change) => {
          if (change.type === "removed") {
            io.to("segreteria").emit("patientRemoved", { id: change.doc.id });
            return;
          }
          io.to("segreteria").emit("patientChanged", {
            id: change.doc.id,
            ...change.doc.data(),
          });
        });
      }

      publishSalaSnapshot(io);
      publishStudioSnapshots(io);
    },
    (err) => {
      console.error("[REALTIME] Errore listener patients:", err?.message);
    },
  );

  db.collection("doctors").onSnapshot(
    (snapshot) => {
      doctors = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
      publishDoctorsSnapshot(io);
      publishSalaSnapshot(io);
      publishStudioSnapshots(io);
    },
    (err) => {
      console.error("[REALTIME] Errore listener doctors:", err?.message);
    },
  );
}
