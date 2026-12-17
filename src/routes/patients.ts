import express from "express";
import { z } from "zod";
import { authenticateToken, authorizeRoles } from "./auth";
import { query, queryOne, txQuery, withTransaction } from "../db";
import { isUuid, normalizeAppointmentTime, todayInRome } from "../lib/dates";
import { mapPatient, PatientDto, PatientRow } from "../lib/rows";

const router = express.Router();

const patientStatus = z.enum([
  "prenotato",
  "in_attesa",
  "in_visita",
  "completato",
  "in_archivio",
]);

const appointmentTimeSchema = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .refine((value) => normalizeAppointmentTime(value) !== null, {
    message: "Data e ora non valide",
  });

const createPatientSchema = z
  .object({
    full_name: z.string().trim().min(1).max(200),
    assigned_doctor: z.string().trim().min(1).max(200),
    appointment_time: appointmentTimeSchema,
    status: patientStatus,
    phone: z.string().trim().max(30).optional(),
    medistudio_doctor_id: z.number().int().positive().optional(),
  })
  .strict();

const updatePatientSchema = z
  .object({
    full_name: z.string().trim().min(1).max(200).optional(),
    assigned_doctor_name: z.string().trim().min(1).max(200).optional(),
    appointment_time: appointmentTimeSchema.optional(),
    phone: z.string().trim().max(30).optional(),
  })
  .strict();

const bulkPatientSchema = z
  .object({
    full_name: z.string().trim().min(1).max(200),
    appointment_time: appointmentTimeSchema,
    assigned_doctor: z.string().trim().max(200).optional(),
    status: patientStatus.optional(),
    phone: z.string().trim().max(30).optional(),
    medistudio_doctor_id: z.number().int().positive().optional(),
  })
  .strict();

const bulkSchema = z
  .object({
    data: z.array(bulkPatientSchema).min(1).max(500),
  })
  .strict();

interface ResolvedDoctor {
  doctorId?: string;
  doctorName: string;
}

/**
 * Risolve il medico per ID (se UUID) oppure per nome esatto.
 * Se non esiste, il paziente resta senza `assigned_doctor_id` e conserva
 * il nome digitato, come faceva Firestore.
 */
async function resolveDoctor(assignedDoctor: string): Promise<ResolvedDoctor> {
  if (isUuid(assignedDoctor)) {
    const byId = await queryOne<{ id: string; name: string }>(
      `SELECT id, name FROM dbo.doctors WHERE id = @id`,
      { id: assignedDoctor },
    );
    if (byId) return { doctorId: byId.id, doctorName: byId.name };
  }

  const byName = await queryOne<{ id: string; name: string }>(
    `SELECT TOP (1) id, name FROM dbo.doctors WHERE name = @name`,
    { name: assignedDoctor },
  );
  if (byName) return { doctorId: byName.id, doctorName: byName.name };

  return { doctorName: assignedDoctor };
}

interface NewPatientInput {
  full_name: string;
  appointment_time: string;
  status: string;
  doctorId?: string;
  doctorName: string;
  phone?: string;
  medistudioDoctorId?: number;
}

/** Prossimo numero di coda globale (assegnato solo all'arrivo). */
async function nextAssignedNumber(): Promise<number> {
  const rows = await query<{ n: number }>(
    `SELECT NEXT VALUE FOR dbo.PatientNumberSeq AS n`,
  );
  return rows[0].n;
}

/** Inserisce un appuntamento e restituisce la riga completa (numero incluso se in_attesa). */
async function insertPatient(input: NewPatientInput): Promise<PatientDto> {
  const assignedNumber =
    input.status === "in_attesa" ? await nextAssignedNumber() : null;

  const rows = await query<PatientRow>(
    `INSERT INTO dbo.patients
       (assigned_number, full_name, appointment_time, status,
        assigned_doctor_name, assigned_doctor_id, phone, medistudio_doctor_id,
        source)
     OUTPUT INSERTED.*
     VALUES (@assigned_number, @full_name, @appointment_time, @status,
             @doctor_name, @doctor_id, @phone, @medistudio_doctor_id,
             'manual')`,
    {
      assigned_number: assignedNumber,
      full_name: input.full_name,
      appointment_time: input.appointment_time,
      status: input.status,
      doctor_name: input.doctorName,
      doctor_id:
        input.status === "in_attesa" && input.doctorId ? input.doctorId : null,
      phone: input.phone && input.phone.length > 0 ? input.phone : null,
      medistudio_doctor_id: input.medistudioDoctorId ?? null,
    },
  );

  return mapPatient(rows[0]);
}

export function setupPatientRoutes() {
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
        const {
          full_name,
          assigned_doctor,
          appointment_time,
          status,
          phone,
          medistudio_doctor_id,
        } = parsed.data;

        const normalizedTime = normalizeAppointmentTime(appointment_time)!;
        const existing = await queryOne<{ id: string }>(
          `SELECT TOP (1) id
             FROM dbo.patients
            WHERE LOWER(LTRIM(RTRIM(full_name))) = LOWER(@full_name)
              AND appointment_time = @appointment_time`,
          { full_name, appointment_time: normalizedTime },
        );
        if (existing) {
          res.status(409).json({
            error:
              "Esiste già un appuntamento con lo stesso nome e orario (Medistudio o manuale)",
          });
          return;
        }

        const { doctorId, doctorName } = await resolveDoctor(assigned_doctor);
        const patient = await insertPatient({
          full_name,
          appointment_time: normalizedTime,
          status,
          doctorId,
          doctorName,
          phone,
          medistudioDoctorId: medistudio_doctor_id,
        });

        // Il polling SQL (realtime.ts) propaga ai client solo i campi
        // previsti per il loro ruolo.
        res.status(201).json(patient);
      } catch (err: any) {
        console.error("[PATIENTS] Errore creazione paziente:", err?.message);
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
        const created: PatientDto[] = [];
        const doctorCache = new Map<string, ResolvedDoctor>();

        const cachedResolve = async (name: string): Promise<ResolvedDoctor> => {
          const cached = doctorCache.get(name);
          if (cached) return cached;
          const resolved = await resolveDoctor(name);
          doctorCache.set(name, resolved);
          return resolved;
        };

        for (const patient of parsed.data.data) {
          try {
            const appointmentTime = normalizeAppointmentTime(
              patient.appointment_time,
            )!;

            const duplicate = await queryOne<{ id: string }>(
              `SELECT TOP (1) id
                 FROM dbo.patients
                WHERE full_name = @full_name
                  AND appointment_time = @appointment_time`,
              {
                full_name: patient.full_name,
                appointment_time: appointmentTime,
              },
            );

            if (duplicate) {
              continue;
            }

            let doctorId: string | undefined;
            let doctorName = patient.assigned_doctor || "N/A";

            if (patient.assigned_doctor) {
              const resolved = await cachedResolve(patient.assigned_doctor);
              doctorId = resolved.doctorId;
              doctorName = resolved.doctorName;
            }

            const createdPatient = await insertPatient({
              full_name: patient.full_name,
              appointment_time: appointmentTime,
              status: patient.status || "prenotato",
              doctorId,
              doctorName,
              phone: patient.phone,
              medistudioDoctorId: patient.medistudio_doctor_id,
            });

            created.push(createdPatient);
          } catch (innerErr: any) {
            console.error(
              "[PATIENTS] Errore singolo paziente nel bulk import:",
              innerErr?.message,
            );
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
    async (_req, res) => {
      try {
        const rows = await query<PatientRow>(
          `SELECT * FROM dbo.patients
            ORDER BY assigned_number ASC, appointment_time ASC`,
        );
        res.json(rows.map(mapPatient));
      } catch (err: any) {
        console.error("[PATIENTS] Errore lettura pazienti:", err?.message);
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  router.put(
    "/:id/call",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico"),
    async (req, res): Promise<void> => {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: "Paziente non trovato" });
        return;
      }

      try {
        const patient = await queryOne<{ assigned_doctor_id: string | null }>(
          `SELECT assigned_doctor_id FROM dbo.patients WHERE id = @id`,
          { id },
        );

        if (!patient) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }

        const doctorId = patient.assigned_doctor_id;
        if (!doctorId) {
          res.status(400).json({ error: "Paziente senza medico assegnato" });
          return;
        }

        await withTransaction(async (transaction) => {
          // Un solo paziente in visita per medico: il precedente viene
          // marcato completato nello stesso commit.
          await txQuery(
            transaction,
            `UPDATE dbo.patients
                SET status = 'completato',
                    completed_at = SYSUTCDATETIME(),
                    medistudio_event = NULL,
                    updated_at = SYSUTCDATETIME()
              WHERE assigned_doctor_id = @doctor_id
                AND status = 'in_visita'
                AND id <> @id`,
            { doctor_id: doctorId, id },
          );

          await txQuery(
            transaction,
            `UPDATE dbo.patients
                SET status = 'in_visita',
                    completed_at = NULL,
                    updated_at = SYSUTCDATETIME()
              WHERE id = @id`,
            { id },
          );
        });

        res.json({ id, status: "in_visita" });
      } catch (err: any) {
        console.error(
          "[PATIENTS] Errore in PUT /patients/:id/call:",
          err?.message,
        );
        res.status(500).json({ error: "Errore del server" });
      }
    },
  );

  // Riassegna il medico di un paziente in attesa o in visita
  router.put(
    "/:id/doctor",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res): Promise<void> => {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: "Paziente non trovato" });
        return;
      }
      const parsed = z
        .object({ doctor_id: z.string().trim().min(1).max(50) })
        .strict()
        .safeParse(req.body);
      if (!parsed.success || !isUuid(parsed.data.doctor_id)) {
        res.status(400).json({ error: "Medico non valido" });
        return;
      }
      try {
        const patient = await queryOne<{ status: string }>(
          `SELECT status FROM dbo.patients WHERE id = @id`,
          { id },
        );
        if (!patient) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }
        if (
          patient.status !== "prenotato" &&
          patient.status !== "in_attesa" &&
          patient.status !== "in_visita"
        ) {
          res.status(409).json({
            error:
              "Riassegnazione consentita solo per pazienti in coda o prenotati",
          });
          return;
        }
        const doctor = await queryOne<{
          id: string;
          name: string;
          active: boolean;
        }>(
          `SELECT id, name, active FROM dbo.doctors WHERE id = @id`,
          { id: parsed.data.doctor_id },
        );
        if (!doctor || !doctor.active) {
          res.status(409).json({ error: "Il medico non è attivo" });
          return;
        }
        if (patient.status === "in_visita") {
          const busy = await queryOne<{ id: string }>(
            `SELECT TOP (1) id FROM dbo.patients
              WHERE assigned_doctor_id = @doctor_id
                AND status = 'in_visita'
                AND id <> @id`,
            { doctor_id: doctor.id, id },
          );
          if (busy) {
            res.status(409).json({
              error: "Il medico ha già un paziente in visita",
            });
            return;
          }
        }
        await query(
          `UPDATE dbo.patients
              SET assigned_doctor_id = @doctor_id,
                  assigned_doctor_name = @doctor_name,
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`,
          { id, doctor_id: doctor.id, doctor_name: doctor.name },
        );
        res.json({
          id,
          assigned_doctor_id: doctor.id,
          assigned_doctor_name: doctor.name,
        });
      } catch (err: any) {
        console.error("[PATIENTS] Errore riassegnazione medico:", err?.message);
        res.status(500).json({ error: "Errore del server" });
      }
    },
  );

  // Segnala arrivo: da "prenotato" → "in_attesa" (aggiunge assigned_doctor_id)
  router.put(
    "/:id/arrive",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req, res): Promise<void> => {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: "Paziente non trovato" });
        return;
      }

      try {
        const patient = await queryOne<{
          assigned_doctor_name: string | null;
          medistudio_doctor_id: number | null;
        }>(
          `SELECT assigned_doctor_name, medistudio_doctor_id
             FROM dbo.patients WHERE id = @id`,
          { id },
        );

        if (!patient) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }

        const doctorName = patient.assigned_doctor_name;
        if (!doctorName) {
          res.status(400).json({
            error: "Nessun medico assegnato al paziente",
          });
          return;
        }

        const doctor = await queryOne<{ id: string }>(
          `SELECT TOP (1) id
             FROM dbo.doctors
            WHERE active = 1
              AND ((@medistudio_doctor_id IS NOT NULL
                    AND medistudio_doctor_id = @medistudio_doctor_id)
                OR name = @name)
            ORDER BY CASE WHEN @medistudio_doctor_id IS NOT NULL
                           AND medistudio_doctor_id = @medistudio_doctor_id
                          THEN 0 ELSE 1 END`,
          {
            name: doctorName,
            medistudio_doctor_id: patient.medistudio_doctor_id ?? null,
          },
        );

        if (!doctor) {
          res.status(400).json({
            error: "Il medico assegnato non è attualmente attivo",
          });
          return;
        }

        await withTransaction(async (transaction) => {
          const rows = await txQuery<{ assigned_number: number | null }>(
            transaction,
            `SELECT assigned_number
               FROM dbo.patients WITH (UPDLOCK, ROWLOCK)
              WHERE id = @id`,
            { id },
          );

          let assignedNumber = rows[0]?.assigned_number ?? null;
          if (assignedNumber === null) {
            const seq = await txQuery<{ n: number }>(
              transaction,
              `SELECT NEXT VALUE FOR dbo.PatientNumberSeq AS n`,
            );
            assignedNumber = seq[0].n;
          }

          await txQuery(
            transaction,
            `UPDATE dbo.patients
                SET status = 'in_attesa',
                    assigned_doctor_id = @doctor_id,
                    assigned_number = @assigned_number,
                    updated_at = SYSUTCDATETIME()
              WHERE id = @id`,
            { id, doctor_id: doctor.id, assigned_number: assignedNumber },
          );
        });

        res.status(200).json({
          id,
          status: "in_attesa",
          assigned_doctor_id: doctor.id,
          assigned_number: (await queryOne<{ assigned_number: number | null }>(
            `SELECT assigned_number FROM dbo.patients WHERE id = @id`,
            { id },
          ))?.assigned_number ?? null,
        });
      } catch (err: any) {
        console.error("[PATIENTS] Errore segnalazione arrivo:", err?.message);
        res.status(500).json({ error: "Impossibile aggiornare lo status" });
      }
    },
  );

  // Ottenere i pazienti di un determinato medico
  router.get(
    "/doctor/:doctorId",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico"),
    async (req, res) => {
      const doctorId = String(req.params.doctorId);

      // ID non valido: nessun medico, stessa risposta "vuota" di Firestore.
      if (!isUuid(doctorId)) {
        res.json({ current: null, next: null });
        return;
      }

      try {
        const currentRows = await query<PatientRow>(
          `SELECT TOP (1) * FROM dbo.patients
            WHERE assigned_doctor_id = @doctor_id
              AND status = 'in_visita'`,
          { doctor_id: doctorId },
        );

        const nextRows = await query<PatientRow>(
          `SELECT TOP (1) * FROM dbo.patients
            WHERE assigned_doctor_id = @doctor_id
              AND status = 'in_attesa'
            ORDER BY appointment_time ASC`,
          { doctor_id: doctorId },
        );

        res.json({
          current: currentRows.length > 0 ? mapPatient(currentRows[0]) : null,
          next: nextRows.length > 0 ? mapPatient(nextRows[0]) : null,
        });
      } catch (err: any) {
        console.error("[PATIENTS] Errore nel recupero pazienti:", err?.message);
        res.status(500).json({ error: "Errore del server" });
      }
    },
  );

  // Manteniamo la route /study/:studyId per retrocompatibilità, ma deprecata
  router.get(
    "/study/:studyId",
    authenticateToken,
    authorizeRoles("admin", "segreteria", "medico"),
    async (_req, res) => {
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

      const id = String(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: "Paziente non trovato" });
        return;
      }

      try {
        const data = parsed.data;
        const sets: string[] = [];
        const params: Record<string, unknown> = { id };

        if (data.full_name !== undefined) {
          sets.push("full_name = @full_name");
          params.full_name = data.full_name;
        }
        if (data.assigned_doctor_name !== undefined) {
          // Come in Firestore il nome non riassegna assigned_doctor_id:
          // la riassegnazione avviene alla segnalazione di arrivo.
          sets.push("assigned_doctor_name = @assigned_doctor_name");
          params.assigned_doctor_name = data.assigned_doctor_name;
        }
        if (data.appointment_time !== undefined) {
          sets.push("appointment_time = @appointment_time");
          params.appointment_time = normalizeAppointmentTime(
            data.appointment_time,
          )!;
        }
        if (data.phone !== undefined) {
          sets.push("phone = @phone");
          params.phone = data.phone.length > 0 ? data.phone : null;
        }

        sets.push("updated_at = SYSUTCDATETIME()");

        const updated = await query<{ id: string }>(
          `UPDATE dbo.patients
              SET ${sets.join(", ")}
            OUTPUT INSERTED.id
            WHERE id = @id`,
          params,
        );

        if (updated.length === 0) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }

        res.json({ message: "Paziente aggiornato con successo" });
      } catch (err: any) {
        console.error(
          "[PATIENTS] Errore aggiornamento paziente:",
          err?.message,
        );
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
      const id = String(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: "Paziente non trovato" });
        return;
      }

      try {
        const patient = await queryOne<{
          assigned_doctor_name: string | null;
          assigned_doctor_id: string | null;
        }>(
          `SELECT assigned_doctor_name, assigned_doctor_id
             FROM dbo.patients
            WHERE id = @id`,
          { id },
        );

        if (!patient) {
          res.status(404).json({ error: "Paziente non trovato" });
          return;
        }

        let doctorName = patient.assigned_doctor_name || "N/A";

        if (
          (!doctorName || doctorName === "N/A") &&
          patient.assigned_doctor_id
        ) {
          const doctor = await queryOne<{ name: string }>(
            `SELECT name FROM dbo.doctors WHERE id = @id`,
            { id: patient.assigned_doctor_id },
          );
          if (doctor) {
            doctorName = doctor.name;
          }
        }

        await query(
          `UPDATE dbo.patients
              SET status = 'in_archivio',
                  last_visit_date = @last_visit_date,
                  assigned_doctor_name = @doctor_name,
                  medistudio_event = NULL,
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`,
          {
            id,
            last_visit_date: todayInRome(),
            doctor_name: doctorName,
          },
        );

        res.json({ message: "Paziente archiviato con successo" });
      } catch (err: any) {
        console.error(
          "[PATIENTS] Errore archiviazione paziente:",
          err?.message,
        );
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
      const id = String(req.params.id);

      // Firestore cancellava senza errore anche un documento inesistente:
      // manteniamo la stessa semantica idempotente.
      if (!isUuid(id)) {
        res.json({ message: "Paziente rimosso" });
        return;
      }

      try {
        await query(`DELETE FROM dbo.patients WHERE id = @id`, { id });
        res.json({ message: "Paziente rimosso" });
      } catch (err: any) {
        console.error("[PATIENTS] Errore rimozione paziente:", err?.message);
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  return router;
}
