import express from "express";
import { z } from "zod";
import { authenticateToken, authorizeRoles } from "./auth";
import { query, txQuery, withTransaction } from "../db";
import { isUuid } from "../lib/dates";
import { DoctorDto, DoctorRow } from "../lib/rows";

const router = express.Router();

const createDoctorSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    study: z.union([z.string().trim().min(1).max(50), z.number().finite()]),
    medistudio_doctor_id: z.number().int().positive().optional(),
  })
  .strict();

const lastPatientSchema = z
  .object({
    last_patient: z.string().trim().min(1).max(200),
  })
  .strict();

function extractLastName(fullName: string): string {
  const cleanName = fullName
    .replace(/^(Dott\.|Dott\.ssa|D\.O\.)\s*/i, "")
    .trim();
  const parts = cleanName.split(/\s+/);
  return (parts[0] || "").toLowerCase();
}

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
        const { name, study, medistudio_doctor_id } = parsed.data;
        const rows = await query<{
          id: string;
          name: string;
          study: string;
          medistudio_doctor_id: number | null;
        }>(
          `INSERT INTO dbo.doctors (name, study, medistudio_doctor_id)
           OUTPUT INSERTED.id, INSERTED.name, INSERTED.study,
                  INSERTED.medistudio_doctor_id
           VALUES (@name, @study, @medistudio_doctor_id)`,
          {
            name,
            study: String(study),
            medistudio_doctor_id: medistudio_doctor_id ?? null,
          },
        );

        res.json(rows[0]);
      } catch (err: any) {
        console.error("[DOCTORS] Errore creazione medico:", err?.message);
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
        const rows = await query<DoctorRow>(
          `SELECT d.id, d.name, d.study, d.last_patient
             FROM dbo.doctors d
             LEFT JOIN dbo.medistudio_doctors m
               ON m.medistudio_doctor_id = d.medistudio_doctor_id
            WHERE d.medistudio_doctor_id IS NULL
               OR (m.obsoleto = 0 AND m.nascosto_agenda = 0)
            ORDER BY d.created_at ASC, d.id ASC`,
        );

        const includeLastPatient =
          req.user?.role === "admin" || req.user?.role === "segreteria";

        const doctors = rows.map((row) => {
          const doctor: Partial<DoctorDto> = {
            id: row.id,
            name: row.name,
            study: row.study,
          };
          if (includeLastPatient) {
            doctor.last_patient = row.last_patient ?? null;
          }
          return doctor;
        });

        res.json(doctors);
      } catch (err: any) {
        console.error("[DOCTORS] Errore active-doctors:", err?.message);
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

      const id = String(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: "Medico non trovato" });
        return;
      }

      try {
        const updated = await query<{ id: string }>(
          `UPDATE dbo.doctors
              SET last_patient = @last_patient,
                  updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.id
            WHERE id = @id`,
          { id, last_patient: parsed.data.last_patient },
        );

        if (updated.length === 0) {
          res.status(404).json({ error: "Medico non trovato" });
          return;
        }

        res.json({
          message: "Paziente aggiunto come ultimo paziente al medico",
        });
      } catch (err: any) {
        console.error(
          "[DOCTORS] Errore aggiornamento ultimo paziente:",
          err?.message,
        );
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
      const id = String(req.params.id);

      // Idempotente come Firestore: un id inesistente non è un errore.
      if (!isUuid(id)) {
        res.json({ message: "Medico rimosso" });
        return;
      }

      try {
        await withTransaction(async (transaction) => {
          // Prima chiudiamo le visite in corso: il FK ON DELETE SET NULL
          // azzererebbe assigned_doctor_id e perderemmo il collegamento.
          await txQuery(
            transaction,
            `UPDATE dbo.patients
                SET status = 'completato', updated_at = SYSUTCDATETIME()
              WHERE assigned_doctor_id = @doctor_id
                AND status = 'in_visita'`,
            { doctor_id: id },
          );

          await txQuery(transaction, `DELETE FROM dbo.doctors WHERE id = @id`, {
            id,
          });
        });

        res.json({ message: "Medico rimosso" });
      } catch (err: any) {
        console.error("[DOCTORS] Errore rimozione medico:", err?.message);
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
    async (_req, res) => {
      try {
        const medistudioDoctors = await query<{
          medistudio_doctor_id: number;
          name: string;
          study: string | null;
        }>(
          `SELECT medistudio_doctor_id, name, study
             FROM dbo.medistudio_doctors
            WHERE obsoleto = 0 AND nascosto_agenda = 0`,
        );
        const activeDoctors = await query<{
          id: string;
          name: string;
          study: string;
          medistudio_doctor_id: number | null;
        }>(
          `SELECT d.id, d.name, d.study, d.medistudio_doctor_id
             FROM dbo.doctors d
             LEFT JOIN dbo.medistudio_doctors m
               ON m.medistudio_doctor_id = d.medistudio_doctor_id
            WHERE d.medistudio_doctor_id IS NULL
               OR (m.obsoleto = 0 AND m.nascosto_agenda = 0)`,
        );

        const byName = new Map(
          activeDoctors.map((doctor) => [
            doctor.name,
            {
              id: doctor.id,
              name: doctor.name,
              study: doctor.study,
              medistudio_doctor_id: doctor.medistudio_doctor_id,
            },
          ]),
        );

        const allDoctors: Array<{
          id: string;
          name: string;
          study: string;
          medistudio_doctor_id: number | null;
        }> = medistudioDoctors.map((doctor) => {
          const active = byName.get(doctor.name);
          if (active) {
            return {
              id: active.id,
              name: active.name,
              study: active.study,
              medistudio_doctor_id:
                active.medistudio_doctor_id ?? doctor.medistudio_doctor_id,
            };
          }
          return {
            id: `medistudio-${doctor.medistudio_doctor_id}`,
            name: doctor.name,
            study: doctor.study || "N/A",
            medistudio_doctor_id: doctor.medistudio_doctor_id,
          };
        });

        for (const active of activeDoctors) {
          if (!allDoctors.some((d) => d.name === active.name)) {
            allDoctors.push({
              id: active.id,
              name: active.name,
              study: active.study,
              medistudio_doctor_id: active.medistudio_doctor_id,
            });
          }
        }

        allDoctors.sort((a, b) =>
          extractLastName(a.name).localeCompare(extractLastName(b.name), "it"),
        );

        res.json(allDoctors);
      } catch (err: any) {
        console.error("[DOCTORS] Errore all-doctors:", err?.message);
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Ottenere la lista di tutti i nomi dei medici disponibili
  router.get(
    "/doctor-list",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (_req, res) => {
      try {
        const rows = await query<{
          medistudio_doctor_id: number;
          name: string;
          study: string | null;
        }>(
          `SELECT medistudio_doctor_id, name, study
             FROM dbo.medistudio_doctors
            WHERE obsoleto = 0 AND nascosto_agenda = 0
            ORDER BY name`,
        );
        res.json(rows);
      } catch (err: any) {
        console.error("[DOCTORS] Errore doctor-list:", err?.message);
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  return router;
}
