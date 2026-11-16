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
exports.setupDoctorRoutes = setupDoctorRoutes;
const express_1 = __importDefault(require("express"));
const zod_1 = require("zod");
const auth_1 = require("./auth");
const firebase_1 = require("../firebase");
const router = express_1.default.Router();
const createDoctorSchema = zod_1.z
    .object({
    name: zod_1.z.string().trim().min(1).max(200),
    study: zod_1.z.union([
        zod_1.z.string().trim().min(1).max(50),
        zod_1.z.number().finite(),
    ]),
})
    .strict();
const lastPatientSchema = zod_1.z
    .object({
    last_patient: zod_1.z.string().trim().min(1).max(200),
})
    .strict();
const doctorNameSchema = zod_1.z
    .object({
    name: zod_1.z.string().trim().min(1).max(200),
})
    .strict();
function setupDoctorRoutes() {
    // Aggiungere un nuovo medico
    router.post("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = createDoctorSchema.safeParse(req.body);
        if (!parsed.success) {
            return res
                .status(400)
                .json({ error: "Nome e studio sono obbligatori" });
        }
        try {
            const { name, study } = parsed.data;
            const newDoctorRef = yield firebase_1.db
                .collection("doctors")
                .add({ name, study });
            const newDoctor = yield newDoctorRef.get();
            res.json(Object.assign({ id: newDoctorRef.id }, newDoctor.data()));
        }
        catch (err) {
            console.error("[DOCTORS] Errore creazione medico");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Ottenere i medici attivi e (solo per admin/segreteria) l'ultimo paziente chiamato
    router.get("/active-doctors", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico", "sala-attesa"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a, _b;
        try {
            const doctorsSnap = yield firebase_1.db.collection("doctors").get();
            const includeLastPatient = ((_a = req.user) === null || _a === void 0 ? void 0 : _a.role) === "admin" || ((_b = req.user) === null || _b === void 0 ? void 0 : _b.role) === "segreteria";
            const doctors = doctorsSnap.docs.map((doc) => {
                var _a;
                const data = doc.data();
                const base = {
                    id: doc.id,
                    name: data.name,
                    study: data.study,
                };
                return includeLastPatient
                    ? Object.assign(Object.assign({}, base), { last_patient: (_a = data.last_patient) !== null && _a !== void 0 ? _a : null }) : base;
            });
            res.json(doctors);
        }
        catch (err) {
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Aggiornare ultimo paziente chiamato del medico
    router.put("/:id/call", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria", "medico"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = lastPatientSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: "Dati non validi" });
            return;
        }
        try {
            const id = req.params.id;
            const doctorRef = firebase_1.db.collection("doctors").doc(id);
            const doctorSnap = yield doctorRef.get();
            if (!doctorSnap.exists) {
                res.status(404).json({ error: "Medico non trovato" });
                return;
            }
            yield doctorRef.update({ last_patient: parsed.data.last_patient });
            res.json({
                message: "Paziente aggiunto come ultimo paziente al medico",
            });
        }
        catch (err) {
            console.error("[DOCTORS] Errore aggiornamento ultimo paziente");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Rimuovere un medico dalla lista
    router.delete("/:id", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const { id } = req.params;
        try {
            yield firebase_1.db.collection("doctors").doc(id).delete();
            const patientsRef = firebase_1.db.collection("patients");
            const inVisitaSnap = yield patientsRef
                .where("assigned_doctor_id", "==", id)
                .where("status", "==", "in_visita")
                .get();
            if (!inVisitaSnap.empty) {
                const batch = firebase_1.db.batch();
                inVisitaSnap.docs.forEach((pDoc) => {
                    batch.update(pDoc.ref, { status: "completato" });
                });
                yield batch.commit();
            }
            res.json({ message: "Medico rimosso" });
        }
        catch (err) {
            console.error("[DOCTORS] Errore rimozione medico");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // ========== DOCTOR-LIST Routes ==========
    // Ottenere TUTTI i medici con i loro dati (sia attivi che non)
    router.get("/all-doctors", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const doctorListSnap = yield firebase_1.db.collection("doctor-list").get();
            const doctorNames = doctorListSnap.docs.map((doc) => doc.data().name);
            const doctorsSnap = yield firebase_1.db.collection("doctors").get();
            const doctorsData = doctorsSnap.docs.reduce((acc, doc) => {
                acc[doc.data().name] = Object.assign({ id: doc.id }, doc.data());
                return acc;
            }, {});
            const allDoctors = doctorNames.map((name) => {
                if (doctorsData[name]) {
                    return doctorsData[name];
                }
                return { id: `temp-${name}`, name, study: "N/A" };
            });
            const extractLastName = (fullName) => {
                const cleanName = fullName
                    .replace(/^(Dott\.|Dott\.ssa|D\.O\.)\s*/i, "")
                    .trim();
                const parts = cleanName.split(/\s+/);
                return parts[0].toLowerCase();
            };
            allDoctors.sort((a, b) => {
                const lastNameA = extractLastName(a.name);
                const lastNameB = extractLastName(b.name);
                return lastNameA.localeCompare(lastNameB, "it");
            });
            res.json(allDoctors);
        }
        catch (err) {
            console.error("[DOCTORS] Errore recuperando all-doctors");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Ottenere la lista di tutti i nomi dei medici disponibili
    router.get("/doctor-list", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const doctorListSnap = yield firebase_1.db.collection("doctor-list").get();
            const doctorNames = doctorListSnap.docs.map((doc) => doc.data().name);
            doctorNames.sort();
            res.json(doctorNames);
        }
        catch (err) {
            console.error("[DOCTORS] Errore recuperando doctor-list");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    // Aggiungere un nuovo nome alla lista dei medici disponibili
    router.post("/doctor-list", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = doctorNameSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Nome è obbligatorio" });
        }
        try {
            const { name } = parsed.data;
            const existingSnap = yield firebase_1.db
                .collection("doctor-list")
                .where("name", "==", name)
                .get();
            if (!existingSnap.empty) {
                return res
                    .status(400)
                    .json({ error: "Nome già presente nella lista" });
            }
            yield firebase_1.db.collection("doctor-list").add({ name });
            res.json({ message: "Nome aggiunto alla lista", name });
        }
        catch (err) {
            console.error("[DOCTORS] Errore aggiungendo nome a doctor-list");
            res.status(500).json({ error: "Errore nel server" });
        }
    }));
    return router;
}
