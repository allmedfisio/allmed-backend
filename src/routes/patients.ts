import express from "express";
import { z } from "zod";
import { authenticateToken, authorizeRoles } from "./auth";
import { db } from "../firebase";

const router = express.Router();

const patientStatus = z.enum([
  "prenotato",
  "in_attesa",
  "in_visita",
  "completato",
  "in_archivio",
]);

const createPatientSchema = z
  .object({
    full_name: z.string().trim().min(1).max(200),
    assigned_doctor: z.string().trim().min(1).max(200),
    appointment_time: z.string().trim().min(1).max(50),
    status: patientStatus,
    phone: z.string().trim().max(30).optional(),
  })
  .strict();

const updatePatientSchema = z
  .object({
    full_name: z.string().trim().min(1).max(200).optional(),
    assigned_doctor_name: z.string().trim().min(1).max(200).optional(),
    appointment_time: z.string().trim().min(1).max(50).optional(),
    phone: z.string().trim().max(30).optional(),
  })
  .strict();

const bulkPatientSchema = z
  .object({
    full_name: z.string().trim().min(1).max(200),
    appointment_time: z.string().trim().min(1).max(50),
    assigned_doctor: z.string().trim().max(200).optional(),
    status: patientStatus.optional(),
    phone: z.string().trim().max(30).optional(),
  })
  .strict();

const bulkSchema = z
  .object({
    data: z.array(bulkPatientSchema).min(1).max(500),
  })
  .strict();

export function setupPatientRoutes() {
  const patientsRef = db.collection("patients");

  // Funzione per ottenere il prossimo numero progressivo
  async function getNextNumber(): Promise<number> {
    const snapshot = await patientsRef
      .orderBy("assigned_number", "desc")
      .limit(1)
      .get();
    const max = snapshot.empty
      ? 0
      : snapshot.docs[0].data().assigned_number || 0;
    return max + 1;
  }

  async function resolveDoctor(assignedDoctor: string): Promise<{
    doctorId?: string;
    doctorName: string;
  }> {
    let doctorId: string | undefined;
    let doctorName = assignedDoctor;

    const doctorDoc = await db
      .collection("doctors")
      .doc(assignedDoctor)
      .get();

    if (doctorDoc.exists) {
      doctorId = assignedDoctor;
      doctorName = doctorDoc.data()?.name || assignedDoctor;
      return { doctorId, doctorName };
    }

    const doctorByName = await db
      .collection("doctors")
      .where("name", "==", assignedDoctor)
      .limit(1)
      .get();

    if (!doctorByName.empty) {
      doctorId = doctorByName.docs[0].id;
      doctorName = doctorByName.docs[0].data().name;
    }

    return { doctorId, doctorName };
  }

  // Aggiungere un nuovo paziente
  router.post(
    "/",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      const parsed = createPatientSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Dati paziente non validi" });
      }

      try {
        const { full_name, assigned_doctor, appointment_time, status, phone } =
          parsed.data;

        const { doctorId, doctorName } = await resolveDoctor(assigned_doctor);
        const assigned_number = await getNextNumber();

        const newPatient: Record<string, any> = {
          full_name,
          assigned_number,
          appointment_time,
          status,
          assigned_doctor_name: doctorName,
          ...(phone ? { phone } : {}),
        };

        if (status === "in_attesa" && doctorId) {
          newPatient.assigned_doctor_id = doctorId;
        }

        const docRef = await patientsRef.add(newPatient);

        // Il listener Firestore centralizzato (realtime.ts) propaga
        // ai client solo i campi previsti per il loro ruolo.
        res.status(201).json({ id: docRef.id, ...newPatient });
      } catch (error) {
        console.error("[PATIENTS] Errore creazione paziente");
        res.status(500).json({ error: "Errore creazione paziente" });
      }
    },
  );

  // Bulk import da Excel
  router.post(
    "/bulk",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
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
            const duplicate = await patientsRef
              .where("full_name", "==", patient.full_name)
              .where("appointment_time", "==", patient.appointment_time)
              .get();

            if (!duplicate.empty) {
              continue;
            }

            let doctorId: string | undefined;
            let doctorName = patient.assigned_doctor || "N/A";

            if (patient.assigned_doctor) {
              const resolved = await resolveDoctor(patient.assigned_doctor);
              doctorId = resolved.doctorId;
              doctorName = resolved.doctorName;
            }

            const newData: Record<string, any> = {
              full_name: patient.full_name,
              assigned_doctor_name: doctorName,
              appointment_time: patient.appointment_time,
              assigned_number: await getNextNumber(),
              status: patient.status || "prenotato",
              ...(patient.phone ? { phone: patient.phone } : {}),
            };

            if (newData.status === "in_attesa" && doctorId) {
              newData.assigned_doctor_id = doctorId;
            }

            const docRef = await patientsRef.add(newData);
            created.push({ id: docRef.id, ...newData });
          } catch (innerErr) {
            console.error("[PATIENTS] Errore singolo paziente nel bulk import");
          }
        }

        res.status(201).json({ created, processed: parsed.data.data.length });
      } catch (err: any) {
        console.error("[PATIENTS] Errore bulk import:", err?.message);
        res.status(500).json({ error: "Import pazienti non riuscito" });
      }
    },
  );

  // Ottenere la lista dei pazienti
  router.get(
    "/waiting",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res) => {
      try {
        const snapshot = await patientsRef.orderBy("assigned_number").get();
        const patients = snapshot.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
        }));
        res.json(patients);
      } catch (err) {
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  router.put(
    "/:id/call",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico"),
    async (req, res): Promise<void> => {
      const { id } = req.params;
      try {
        const patientRef = patientsRef.doc(id);
        const patientSnap = await patientRef.get();
        if (!patientSnap.exists) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }
        const { assigned_doctor_id } = patientSnap.data()!;
        if (!assigned_doctor_id) {
          res.status(400).json({ error: "Paziente senza medico assegnato" });
          return;
        }

        const prevSnap = await patientsRef
          .where("assigned_doctor_id", "==", assigned_doctor_id)
          .where("status", "==", "in_visita")
          .get();

        const batch = db.batch();
        prevSnap.docs.forEach((doc) => {
          if (doc.id !== id) {
            batch.update(patientsRef.doc(doc.id), { status: "completato" });
          }
        });
        await batch.commit();

        await patientRef.update({ status: "in_visita" });
        res.json({ id, status: "in_visita" });
        return;
      } catch (err) {
        console.error("[PATIENTS] Errore in PUT /patients/:id/call");
        res.status(500).json({ error: "Errore del server" });
        return;
      }
    },
  );

  // Segnala arrivo: da "prenotato" → "in_attesa" (aggiunge assigned_doctor_id)
  router.put(
    "/:id/arrive",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res): Promise<void> => {
      const { id } = req.params;
      try {
        const patientDoc = await patientsRef.doc(id).get();
        if (!patientDoc.exists) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }
        const patientData = patientDoc.data();
        const doctorName = patientData?.assigned_doctor_name;

        let doctorId: string | undefined;
        if (doctorName) {
          const doctorByName = await db
            .collection("doctors")
            .where("name", "==", doctorName)
            .limit(1)
            .get();

          if (!doctorByName.empty) {
            doctorId = doctorByName.docs[0].id;
          } else {
            res.status(400).json({
              error: "Il medico assegnato non è attualmente attivo",
            });
            return;
          }
        } else {
          res.status(400).json({
            error: "Nessun medico assegnato al paziente",
          });
          return;
        }

        const updateData: Record<string, any> = { status: "in_attesa" };
        if (doctorId) {
          updateData.assigned_doctor_id = doctorId;
        }

        await patientsRef.doc(id).update(updateData);

        res.status(200).json({
          id,
          status: "in_attesa",
          ...(doctorId && { assigned_doctor_id: doctorId }),
        });
        return;
      } catch (err) {
        console.error("[PATIENTS] Errore segnalazione arrivo");
        res.status(500).json({ error: "Impossibile aggiornare lo status" });
        return;
      }
    },
  );

  // Ottenere i pazienti di un determinato medico
  router.get(
    "/doctor/:doctorId",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico"),
    async (req, res) => {
      const { doctorId } = req.params;
      try {
        const currentSnapshot = await patientsRef
          .where("assigned_doctor_id", "==", doctorId)
          .where("status", "==", "in_visita")
          .limit(1)
          .get();

        const currentPatient = !currentSnapshot.empty
          ? {
              id: currentSnapshot.docs[0].id,
              ...currentSnapshot.docs[0].data(),
            }
          : null;

        const nextSnapshot = await patientsRef
          .where("assigned_doctor_id", "==", doctorId)
          .where("status", "==", "in_attesa")
          .orderBy("appointment_time")
          .limit(1)
          .get();

        const nextPatient = !nextSnapshot.empty
          ? { id: nextSnapshot.docs[0].id, ...nextSnapshot.docs[0].data() }
          : null;

        res.json({
          current: currentPatient,
          next: nextPatient,
        });
      } catch (err) {
        console.error("[PATIENTS] Errore nel recupero pazienti");
        res.status(500).json({ error: "Errore del server" });
      }
    },
  );

  // Manteniamo la route /study/:studyId per retrocompatibilità, ma deprecata
  router.get(
    "/study/:studyId",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico"),
    async (req, res) => {
      res
        .status(410)
        .json({ error: "Route deprecata. Usare /doctor/:doctorId" });
    },
  );

  // Modificare un paziente (solo campi whitelisted)
  router.put(
    "/:id",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res) => {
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
        await patientsRef.doc(id).update(parsed.data);
        res.json({ message: "Paziente aggiornato con successo" });
      } catch (err) {
        console.error("[PATIENTS] Errore aggiornamento paziente");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Archiviare un paziente
  router.put(
    "/:id/archive",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res) => {
      try {
        const { id } = req.params;
        const now = new Date().toISOString().split("T")[0];

        const patientDoc = await patientsRef.doc(id).get();
        if (!patientDoc.exists) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }
        const patientData = patientDoc.data();

        let doctorName = patientData?.assigned_doctor_name || "N/A";

        if (
          (!doctorName || doctorName === "N/A") &&
          patientData?.assigned_doctor_id
        ) {
          const doctorRef = await db
            .collection("doctors")
            .doc(patientData.assigned_doctor_id)
            .get();
          if (doctorRef.exists) {
            doctorName = doctorRef.data()?.name || "N/A";
          }
        }

        await patientsRef.doc(id).update({
          status: "in_archivio",
          last_visit_date: now,
          assigned_doctor_name: doctorName,
        });

        res.json({ message: "Paziente archiviato con successo" });
      } catch (err) {
        console.error("[PATIENTS] Errore archiviazione paziente");
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Rimuovere un paziente dalla lista
  router.delete(
    "/:id",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res) => {
      try {
        const { id } = req.params;
        await patientsRef.doc(id).delete();
        res.json({ message: "Paziente rimosso" });
      } catch (err) {
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  return router;
}
