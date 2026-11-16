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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.setupPatientRoutes = setupPatientRoutes;
const express_1 = __importDefault(require("express"));
const zod_1 = require("zod");
const auth_1 = require("./auth");
const firebase_1 = require("../firebase");
const router = express_1.default.Router();
const patientStatus = zod_1.z.enum([
    "prenotato",
    "in_attesa",
    "in_visita",
    "completato",
    "in_archivio",
]);
const createPatientSchema = zod_1.z
    .object({
    full_name: zod_1.z.string().trim().min(1).max(200),
    assigned_doctor: zod_1.z.string().trim().min(1).max(200),
    appointment_time: zod_1.z.string().trim().min(1).max(50),
    status: patientStatus,
    phone: zod_1.z.string().trim().max(30).optional(),
})
    .strict();
const updatePatientSchema = zod_1.z
    .object({
    full_name: zod_1.z.string().trim().min(1).max(200).optional(),
    assigned_doctor_name: zod_1.z.string().trim().min(1).max(200).optional(),
    appointment_time: zod_1.z.string().trim().min(1).max(50).optional(),
    phone: zod_1.z.string().trim().max(30).optional(),
})
    .strict();
const bulkPatientSchema = zod_1.z
    .object({
    full_name: zod_1.z.string().trim().min(1).max(200),
    appointment_time: zod_1.z.string().trim().min(1).max(50),
    assigned_doctor: zod_1.z.string().trim().max(200).optional(),
    status: patientStatus.optional(),
    phone: zod_1.z.string().trim().max(30).optional(),
})
    .strict();
const bulkSchema = zod_1.z
    .object({
    data: zod_1.z.array(bulkPatientSchema).min(1).max(500),
})
    .strict();
function setupPatientRoutes() {
    const patientsRef = firebase_1.db.collection("patients");
    // Funzione per ottenere il prossimo numero progressivo
    function getNextNumber() {
        return __awaiter(this, void 0, void 0, function* () {
            const snapshot = yield patientsRef
                .orderBy("assigned_number", "desc")
                .limit(1)
                .get();
            const max = snapshot.empty
                ? 0
                : snapshot.docs[0].data().assigned_number || 0;
            return max + 1;
        });
    }
    function resolveDoctor(assignedDoctor) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a;
            let doctorId;
            let doctorName = assignedDoctor;
            const doctorDoc = yield firebase_1.db
                .collection("doctors")
                .doc(assignedDoctor)
                .get();
            if (doctorDoc.exists) {
                doctorId = assignedDoctor;
                doctorName = ((_a = doctorDoc.data()) === null || _a === void 0 ? void 0 : _a.name) || assignedDoctor;
                return { doctorId, doctorName };
            }
            const doctorByName = yield firebase_1.db
                .collection("doctors")
                .where("name", "==", assignedDoctor)
                .limit(1)
                .get();
            if (!doctorByName.empty) {
                doctorId = doctorByName.docs[0].id;
                doctorName = doctorByName.docs[0].data().name;
            }
            return { doctorId, doctorName };
        });
    }
    // Aggiungere un nuovo paziente
    router.post("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = createPatientSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Dati paziente non validi" });
        }
        try {
            const { full_name, assigned_doctor, appointment_time, status, phone } = parsed.data;
            const { doctorId, doctorName } = yield resolveDoctor(assigned_doctor);
            const assigned_number = yield getNextNumber();
            const newPatient = Object.assign({ full_name,
                assigned_number,
                appointment_time,
                status, assigned_doctor_name: doctorName }, (phone ? { phone } : {}));
            if (status === "in_attesa" && doctorId) {
                newPatient.assigned_doctor_id = doctorId;
            }
            const docRef = yield patientsRef.add(newPatient);
            // Il listener Firestore centralizzato (realtime.ts) propaga
            // ai client solo i campi previsti per il loro ruolo.
            res.status(201).json(Object.assign({ id: docRef.id }, newPatient));
        }
        catch (error) {
            console.error("[PATIENTS] Errore creazione paziente");
            res.status(500).json({ error: "Errore creazione paziente" });
        }
    }));
    // Bulk import da Excel
    router.post("/bulk", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = bulkSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                error: "Formato dati non valido (max 500 pazienti per import)",
            });
        }
        try {
            const created = [];
            for (const patient of parsed.data.data) {
                try {
                    const duplicate = yield patientsRef
                        .where("full_name", "==", patient.full_name)
                        .where("appointment_time", "==", patient.appointment_time)
                        .get();
                    if (!duplicate.empty) {
                        continue;
                    }
                    let doctorId;
                    let doctorName = patient.assigned_doctor || "N/A";
                    if (patient.assigned_doctor) {
                        const resolved = yield resolveDoctor(patient.assigned_doctor);
                        doctorId = resolved.doctorId;
                        doctorName = resolved.doctorName;
                    }
                    const newData = Object.assign({ full_name: patient.full_name, assigned_doctor_name: doctorName, appointment_time: patient.appointment_time, assigned_number: yield getNextNumber(), status: patient.status || "prenotato" }, (patient.phone ? { phone: patient.phone } : {}));
                    if (newData.status === "in_attesa" && doctorId) {
                        newData.assigned_doctor_id = doctorId;
                    }
                    const docRef = yield patientsRef.add(newData);
                    created.push(Object.assign({ id: docRef.id }, newData));
                }
                catch (innerErr) {
                    console.error("[PATIENTS] Errore singolo paziente nel bulk import");
                }
            }
            res.status(201).json({ created, processed: parsed.data.data.length });
        }
        catch (err) {
            console.error("[PATIENTS] Errore bulk import:", err === null || err === void 0 ? void 0 : err.message);
            res.status(500).json({ error: "Import pazienti non riuscito" });
        }
    }));
    // Ottenere la lista dei pazienti
    router.get("/waiting", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const snapshot = yield patientsRef.orderBy("assigned_number").get();
            const patients = snapshot.docs.map((doc) => (Object.assign({ id: doc.id }, doc.data())));
            res.json(patients);
        }
        catch (err) {
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    router.put("/:id/call", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const { id } = req.params;
        try {
            const patientRef = patientsRef.doc(id);
            const patientSnap = yield patientRef.get();
            if (!patientSnap.exists) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            const { assigned_doctor_id } = patientSnap.data();
            if (!assigned_doctor_id) {
                res.status(400).json({ error: "Paziente senza medico assegnato" });
                return;
            }
            const prevSnap = yield patientsRef
                .where("assigned_doctor_id", "==", assigned_doctor_id)
                .where("status", "==", "in_visita")
                .get();
            const batch = firebase_1.db.batch();
            prevSnap.docs.forEach((doc) => {
                if (doc.id !== id) {
                    batch.update(patientsRef.doc(doc.id), { status: "completato" });
                }
            });
            yield batch.commit();
            yield patientRef.update({ status: "in_visita" });
            res.json({ id, status: "in_visita" });
            return;
        }
        catch (err) {
            console.error("[PATIENTS] Errore in PUT /patients/:id/call");
            res.status(500).json({ error: "Errore del server" });
            return;
        }
    }));
    // Segnala arrivo: da "prenotato" → "in_attesa" (aggiunge assigned_doctor_id)
    router.put("/:id/arrive", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const { id } = req.params;
        try {
            const patientDoc = yield patientsRef.doc(id).get();
            if (!patientDoc.exists) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            const patientData = patientDoc.data();
            const doctorName = patientData === null || patientData === void 0 ? void 0 : patientData.assigned_doctor_name;
            let doctorId;
            if (doctorName) {
                const doctorByName = yield firebase_1.db
                    .collection("doctors")
                    .where("name", "==", doctorName)
                    .limit(1)
                    .get();
                if (!doctorByName.empty) {
                    doctorId = doctorByName.docs[0].id;
                }
                else {
                    res.status(400).json({
                        error: "Il medico assegnato non è attualmente attivo",
                    });
                    return;
                }
            }
            else {
                res.status(400).json({
                    error: "Nessun medico assegnato al paziente",
                });
                return;
            }
            const updateData = { status: "in_attesa" };
            if (doctorId) {
                updateData.assigned_doctor_id = doctorId;
            }
            yield patientsRef.doc(id).update(updateData);
            res.status(200).json(Object.assign({ id, status: "in_attesa" }, (doctorId && { assigned_doctor_id: doctorId })));
            return;
        }
        catch (err) {
            console.error("[PATIENTS] Errore segnalazione arrivo");
            res.status(500).json({ error: "Impossibile aggiornare lo status" });
            return;
        }
    }));
    // Ottenere i pazienti di un determinato medico
    router.get("/doctor/:doctorId", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const { doctorId } = req.params;
        try {
            const currentSnapshot = yield patientsRef
                .where("assigned_doctor_id", "==", doctorId)
                .where("status", "==", "in_visita")
                .limit(1)
                .get();
            const currentPatient = !currentSnapshot.empty
                ? Object.assign({ id: currentSnapshot.docs[0].id }, currentSnapshot.docs[0].data()) : null;
            const nextSnapshot = yield patientsRef
                .where("assigned_doctor_id", "==", doctorId)
                .where("status", "==", "in_attesa")
                .orderBy("appointment_time")
                .limit(1)
                .get();
            const nextPatient = !nextSnapshot.empty
                ? Object.assign({ id: nextSnapshot.docs[0].id }, nextSnapshot.docs[0].data()) : null;
            res.json({
                current: currentPatient,
                next: nextPatient,
            });
        }
        catch (err) {
            console.error("[PATIENTS] Errore nel recupero pazienti");
            res.status(500).json({ error: "Errore del server" });
        }
    }));
    // Manteniamo la route /study/:studyId per retrocompatibilità, ma deprecata
    router.get("/study/:studyId", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        res
            .status(410)
            .json({ error: "Route deprecata. Usare /doctor/:doctorId" });
    }));
    // Modificare un paziente (solo campi whitelisted)
    router.put("/:id", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = updatePatientSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: "Dati paziente non validi" });
            return;
        }
        if (Object.keys(parsed.data).length === 0) {
            res.status(400).json({ error: "Nessun campo da aggiornare" });
            return;
        }
        try {
            const id = req.params.id;
            yield patientsRef.doc(id).update(parsed.data);
            res.json({ message: "Paziente aggiornato con successo" });
        }
        catch (err) {
            console.error("[PATIENTS] Errore aggiornamento paziente");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Archiviare un paziente
    router.put("/:id/archive", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a;
        try {
            const { id } = req.params;
            const now = new Date().toISOString().split("T")[0];
            const patientDoc = yield patientsRef.doc(id).get();
            if (!patientDoc.exists) {
                res.status(404).json({ error: "Paziente non trovato" });
                return;
            }
            const patientData = patientDoc.data();
            let doctorName = (patientData === null || patientData === void 0 ? void 0 : patientData.assigned_doctor_name) || "N/A";
            if ((!doctorName || doctorName === "N/A") &&
                (patientData === null || patientData === void 0 ? void 0 : patientData.assigned_doctor_id)) {
                const doctorRef = yield firebase_1.db
                    .collection("doctors")
                    .doc(patientData.assigned_doctor_id)
                    .get();
                if (doctorRef.exists) {
                    doctorName = ((_a = doctorRef.data()) === null || _a === void 0 ? void 0 : _a.name) || "N/A";
                }
            }
            yield patientsRef.doc(id).update({
                status: "in_archivio",
                last_visit_date: now,
                assigned_doctor_name: doctorName,
            });
            res.json({ message: "Paziente archiviato con successo" });
        }
        catch (err) {
            console.error("[PATIENTS] Errore archiviazione paziente");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Rimuovere un paziente dalla lista
    router.delete("/:id", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const { id } = req.params;
            yield patientsRef.doc(id).delete();
            res.json({ message: "Paziente rimosso" });
        }
        catch (err) {
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    return router;
}
