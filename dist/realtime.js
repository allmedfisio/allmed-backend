"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getPatientsSnapshot = getPatientsSnapshot;
exports.getDoctorsSnapshot = getDoctorsSnapshot;
exports.canSeeLastPatient = canSeeLastPatient;
exports.getSalaSnapshot = getSalaSnapshot;
exports.getStudioSnapshot = getStudioSnapshot;
exports.initRealtime = initRealtime;
const firebase_1 = require("./firebase");
let patients = [];
let doctors = [];
let patientsInitialSnapshotHandled = false;
const ACTIVE_STATUSES = ["in_attesa", "in_visita"];
function getPatientsSnapshot() {
    return patients;
}
/**
 * Snapshot medici inviato ai client: solo i campi necessari alla UI.
 * `last_patient` è un nome di paziente: viaggia unicamente verso admin e
 * segreteria, che lo mostrano nella schermata operativa.
 */
function getDoctorsSnapshot(includeLastPatient = false) {
    return doctors.map((doctor) => {
        var _a;
        const base = {
            id: doctor.id,
            name: doctor.name,
            study: doctor.study,
        };
        if (!includeLastPatient) {
            return base;
        }
        return Object.assign(Object.assign({}, base), { last_patient: (_a = doctor.last_patient) !== null && _a !== void 0 ? _a : null });
    });
}
/** Ruoli che possono vedere il nome dell'ultimo paziente chiamato. */
function canSeeLastPatient(role) {
    return role === "admin" || role === "segreteria";
}
/** Payload minimo per la sala d'attesa: nessun nome, telefono o altro dato personale. */
function getSalaSnapshot() {
    return patients
        .filter((patient) => ACTIVE_STATUSES.includes(patient.status))
        .map((patient) => {
        var _a, _b, _c;
        return ({
            id: patient.id,
            assigned_number: (_a = patient.assigned_number) !== null && _a !== void 0 ? _a : null,
            assigned_doctor_id: (_b = patient.assigned_doctor_id) !== null && _b !== void 0 ? _b : null,
            status: patient.status,
            appointment_time: (_c = patient.appointment_time) !== null && _c !== void 0 ? _c : null,
        });
    });
}
/** Payload di uno studio: solo i pazienti attivi dei medici di quello studio. */
function getStudioSnapshot(study) {
    const doctorIds = new Set(doctors
        .filter((doctor) => String(doctor.study) === study)
        .map((doctor) => doctor.id));
    return patients
        .filter((patient) => patient.assigned_doctor_id &&
        doctorIds.has(patient.assigned_doctor_id) &&
        ACTIVE_STATUSES.includes(patient.status))
        .map((patient) => {
        var _a, _b;
        return ({
            id: patient.id,
            full_name: patient.full_name,
            assigned_number: (_a = patient.assigned_number) !== null && _a !== void 0 ? _a : null,
            assigned_doctor_id: patient.assigned_doctor_id,
            status: patient.status,
            appointment_time: (_b = patient.appointment_time) !== null && _b !== void 0 ? _b : null,
        });
    });
}
function publishStudioSnapshots(io) {
    const studies = new Set(doctors.map((doctor) => String(doctor.study)));
    studies.forEach((study) => {
        if (!study)
            return;
        io.to(`studio-${study}`).emit("studioSnapshot", getStudioSnapshot(study));
    });
}
function publishSalaSnapshot(io) {
    io.to("sala-attesa").emit("salaSnapshot", getSalaSnapshot());
}
/**
 * `doctorsSnapshot` è per-socket: il payload completo (con `last_patient`)
 * va solo ad admin e segreteria, gli altri ruoli ricevono la versione minima.
 */
function publishDoctorsSnapshot(io) {
    io.sockets.sockets.forEach((socket) => {
        var _a, _b;
        const role = String((_b = (_a = socket.data) === null || _a === void 0 ? void 0 : _a.role) !== null && _b !== void 0 ? _b : "");
        socket.emit("doctorsSnapshot", getDoctorsSnapshot(canSeeLastPatient(role)));
    });
}
/**
 * Unico punto che legge Firestore e pubblica i dati in tempo reale.
 * Le route non emettono più eventi con dati dei pazienti: qui si decide
 * esattamente quale payload arriva a ciascuna stanza.
 */
function initRealtime(io) {
    const waitingQuery = firebase_1.db
        .collection("patients")
        .where("status", "in", [
        "prenotato",
        "in_attesa",
        "in_visita",
        "completato",
        "in_archivio",
    ])
        .orderBy("assigned_number");
    waitingQuery.onSnapshot((snapshot) => {
        const isInitialSnapshot = !patientsInitialSnapshotHandled;
        patientsInitialSnapshotHandled = true;
        patients = snapshot.docs.map((doc) => (Object.assign({ id: doc.id }, doc.data())));
        if (isInitialSnapshot) {
            io.to("segreteria").emit("patientsSnapshot", patients);
        }
        else {
            snapshot.docChanges().forEach((change) => {
                if (change.type === "removed") {
                    io.to("segreteria").emit("patientRemoved", { id: change.doc.id });
                    return;
                }
                io.to("segreteria").emit("patientChanged", Object.assign({ id: change.doc.id }, change.doc.data()));
            });
        }
        publishSalaSnapshot(io);
        publishStudioSnapshots(io);
    }, (err) => {
        console.error("[REALTIME] Errore listener patients:", err === null || err === void 0 ? void 0 : err.message);
    });
    firebase_1.db.collection("doctors").onSnapshot((snapshot) => {
        doctors = snapshot.docs.map((doc) => (Object.assign({ id: doc.id }, doc.data())));
        publishDoctorsSnapshot(io);
        publishSalaSnapshot(io);
        publishStudioSnapshots(io);
    }, (err) => {
        console.error("[REALTIME] Errore listener doctors:", err === null || err === void 0 ? void 0 : err.message);
    });
}
