import express from "express";
import { z } from "zod";
import { authenticateToken, authorizeRoles } from "./auth";
import { query } from "../db";
import { isUuid, todayInRome } from "../lib/dates";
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
        const today = todayInRome();
        const studyValue = String(study);

        // Upsert: se il medico esiste già (per id Medistudio o, in mancanza,
        // per nome) lo riattiva sulla stessa riga. Così reinserire un medico
        // rimosso per errore oggi non crea duplicati e conserva l'id a cui
        // sono legati i pazienti.
        let existing: { id: string } | undefined;
        if (medistudio_doctor_id != null) {
          const rowsByMedistudio = await query<{ id: string }>(
            `SELECT TOP 1 id
               FROM dbo.doctors
              WHERE medistudio_doctor_id = @medistudio_doctor_id
              ORDER BY active DESC, updated_at DESC`,
            { medistudio_doctor_id },
          );
          existing = rowsByMedistudio[0];
        }
        if (!existing) {
          const rowsByName = await query<{ id: string }>(
            `SELECT TOP 1 id
               FROM dbo.doctors
              WHERE LOWER(LTRIM(RTRIM(name))) = LOWER(@name)
                AND (medistudio_doctor_id IS NULL
                     OR medistudio_doctor_id = @medistudio_doctor_id)
              ORDER BY active DESC, updated_at DESC`,
            {
              name,
              medistudio_doctor_id: medistudio_doctor_id ?? null,
            },
          );
          existing = rowsByName[0];
        }

        const rows = existing
          ? await query<{
              id: string;
              name: string;
              study: string;
              medistudio_doctor_id: number | null;
            }>(
              `UPDATE dbo.doctors
                  SET name = @name,
                      study = @study,
                      medistudio_doctor_id = COALESCE(@medistudio_doctor_id, medistudio_doctor_id),
                      active = 1,
                      removed_on = NULL,
                      manual = 1,
                      manual_on = @today,
                      study_override_on = @today,
                      updated_at = SYSUTCDATETIME()
                OUTPUT INSERTED.id, INSERTED.name, INSERTED.study,
                       INSERTED.medistudio_doctor_id
                WHERE id = @id`,
              {
                id: existing.id,
                name,
                study: studyValue,
                medistudio_doctor_id: medistudio_doctor_id ?? null,
                today,
              },
            )
          : await query<{
              id: string;
              name: string;
              study: string;
              medistudio_doctor_id: number | null;
            }>(
              `INSERT INTO dbo.doctors
                 (name, study, medistudio_doctor_id, active, manual, manual_on,
                  study_override_on)
               OUTPUT INSERTED.id, INSERTED.name, INSERTED.study,
                      INSERTED.medistudio_doctor_id
               VALUES (@name, @study, @medistudio_doctor_id, 1, 1, @today,
                       @today)`,
              {
                name,
                study: studyValue,
                medistudio_doctor_id: medistudio_doctor_id ?? null,
                today,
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
          `SELECT d.id, d.name, d.study, d.last_patient, d.manual
             FROM dbo.doctors d
             LEFT JOIN dbo.medistudio_doctors m
               ON m.medistudio_doctor_id = d.medistudio_doctor_id
            WHERE d.active = 1
              AND (d.medistudio_doctor_id IS NULL
                   OR (m.obsoleto = 0 AND m.nascosto_agenda = 0))
            ORDER BY d.created_at ASC, d.id ASC`,
        );

        const includeLastPatient =
          req.user?.role === "admin" || req.user?.role === "segreteria";

        const doctors = rows.map((row) => {
          const doctor: Partial<DoctorDto> = {
            id: row.id,
            name: row.name,
            study: row.study,
            manual: Boolean(row.manual),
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

  // Cambiare lo studio del medico (override solo per oggi)
  router.put(
    "/:id/study",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      const id = String(req.params.id);
      if (!isUuid(id)) {
        res.status(404).json({ error: "Medico non trovato" });
        return;
      }
      const parsed = z
        .object({ study: z.string().trim().min(1).max(50) })
        .strict()
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Studio non valido" });
        return;
      }
      try {
        const updated = await query<{ id: string }>(
          `UPDATE dbo.doctors
              SET study = @study,
                  study_override_on = @today,
                  updated_at = SYSUTCDATETIME()
            OUTPUT INSERTED.id
            WHERE id = @id`,
          { id, study: parsed.data.study, today: todayInRome() },
        );
        if (updated.length === 0) {
          res.status(404).json({ error: "Medico non trovato" });
          return;
        }
        res.json({ id, study: parsed.data.study });
      } catch (err: any) {
        console.error("[DOCTORS] Errore modifica studio:", err?.message);
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  // Rimuovere un medico dalla lista (override solo per oggi)
  router.delete(
    "/:id",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      const id = String(req.params.id);

      // Idempotente come Firestore: un id inesistente non è un errore.
      if (!isUuid(id)) {
        res.json({ message: "Medico rimosso per oggi" });
        return;
      }

      try {
        // Non si cancella la riga e non si toccano i pazienti: si nasconde il
        // medico solo per oggi. I pazienti in attesa/visita restano visibili e
        // possono essere riassegnati. Il sync lo riattiva domani se in turno.
        await query(
          `UPDATE dbo.doctors
              SET active = 0,
                  removed_on = @today,
                  updated_at = SYSUTCDATETIME()
            WHERE id = @id`,
          { id, today: todayInRome() },
        );

        res.json({ message: "Medico rimosso per oggi" });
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
            WHERE d.active = 1
              AND (d.medistudio_doctor_id IS NULL
                   OR (m.obsoleto = 0 AND m.nascosto_agenda = 0))`,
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
