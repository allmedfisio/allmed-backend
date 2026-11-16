import express from "express";
import { z } from "zod";
import { authenticateToken, authorizeRoles } from "./auth";
import { db } from "../firebase";

const router = express.Router();

const createDoctorSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    study: z.union([
      z.string().trim().min(1).max(50),
      z.number().finite(),
    ]),
  })
  .strict();

const lastPatientSchema = z
  .object({
    last_patient: z.string().trim().min(1).max(200),
  })
  .strict();

const doctorNameSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
  })
  .strict();

export function setupDoctorRoutes() {
  // Aggiungere un nuovo medico
  router.post(
    "/",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      const parsed = createDoctorSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: "Nome e studio sono obbligatori" });
      }

      try {
        const { name, study } = parsed.data;
        const newDoctorRef = await db
          .collection("doctors")
          .add({ name, study });
        const newDoctor = await newDoctorRef.get();
        res.json({ id: newDoctorRef.id, ...newDoctor.data() });
      } catch (err) {
        console.error("[DOCTORS] Errore creazione medico");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Ottenere i medici attivi e (solo per admin/segreteria) l'ultimo paziente chiamato
  router.get(
    "/active-doctors",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico", "sala-attesa"),
    async (req: any, res) => {
      try {
        const doctorsSnap = await db.collection("doctors").get();
        const includeLastPatient =
          req.user?.role === "admin" || req.user?.role === "segreteria";
        const doctors = doctorsSnap.docs.map((doc) => {
          const data = doc.data();
          const base = {
            id: doc.id,
            name: data.name,
            study: data.study,
          };
          return includeLastPatient
            ? { ...base, last_patient: data.last_patient ?? null }
            : base;
        });
        res.json(doctors);
      } catch (err) {
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Aggiornare ultimo paziente chiamato del medico
  router.put(
    "/:id/call",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico"),
    async (req, res) => {
      const parsed = lastPatientSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Dati non validi" });
        return;
      }

      try {
        const id = req.params.id;
        const doctorRef = db.collection("doctors").doc(id);
        const doctorSnap = await doctorRef.get();
        if (!doctorSnap.exists) {
          res.status(404).json({ error: "Medico non trovato" });
          return;
        }

        await doctorRef.update({ last_patient: parsed.data.last_patient });
        res.json({
          message: "Paziente aggiunto come ultimo paziente al medico",
        });
      } catch (err) {
        console.error("[DOCTORS] Errore aggiornamento ultimo paziente");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Rimuovere un medico dalla lista
  router.delete(
    "/:id",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      const { id } = req.params;
      try {
        await db.collection("doctors").doc(id).delete();

        const patientsRef = db.collection("patients");
        const inVisitaSnap = await patientsRef
          .where("assigned_doctor_id", "==", id)
          .where("status", "==", "in_visita")
          .get();

        if (!inVisitaSnap.empty) {
          const batch = db.batch();
          inVisitaSnap.docs.forEach((pDoc) => {
            batch.update(pDoc.ref, { status: "completato" });
          });
          await batch.commit();
        }

        res.json({ message: "Medico rimosso" });
      } catch (err) {
        console.error("[DOCTORS] Errore rimozione medico");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // ========== DOCTOR-LIST Routes ==========

  // Ottenere TUTTI i medici con i loro dati (sia attivi che non)
  router.get(
    "/all-doctors",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res) => {
      try {
        const doctorListSnap = await db.collection("doctor-list").get();
        const doctorNames = doctorListSnap.docs.map((doc) => doc.data().name);

        const doctorsSnap = await db.collection("doctors").get();
        const doctorsData = doctorsSnap.docs.reduce((acc: any, doc: any) => {
          acc[doc.data().name] = { id: doc.id, ...doc.data() };
          return acc;
        }, {});

        const allDoctors = doctorNames.map((name: string) => {
          if (doctorsData[name]) {
            return doctorsData[name];
          }
          return { id: `temp-${name}`, name, study: "N/A" };
        });

        const extractLastName = (fullName: string): string => {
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
      } catch (err) {
        console.error("[DOCTORS] Errore recuperando all-doctors");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Ottenere la lista di tutti i nomi dei medici disponibili
  router.get(
    "/doctor-list",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res) => {
      try {
        const doctorListSnap = await db.collection("doctor-list").get();
        const doctorNames = doctorListSnap.docs.map((doc) => doc.data().name);
        doctorNames.sort();
        res.json(doctorNames);
      } catch (err) {
        console.error("[DOCTORS] Errore recuperando doctor-list");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Aggiungere un nuovo nome alla lista dei medici disponibili
  router.post(
    "/doctor-list",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      const parsed = doctorNameSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Nome è obbligatorio" });
      }

      try {
        const { name } = parsed.data;
        const existingSnap = await db
          .collection("doctor-list")
          .where("name", "==", name)
          .get();

        if (!existingSnap.empty) {
          return res
            .status(400)
            .json({ error: "Nome già presente nella lista" });
        }

        await db.collection("doctor-list").add({ name });
        res.json({ message: "Nome aggiunto alla lista", name });
      } catch (err) {
        console.error("[DOCTORS] Errore aggiungendo nome a doctor-list");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  return router;
}
