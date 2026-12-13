import express from "express";
import { authenticateToken, authorizeRoles } from "./auth";
import { query, queryOne } from "../db";
import { isUuid, toUtcIso } from "../lib/dates";

const router = express.Router();

/**
 * Stato del sync Medistudio.
 *
 * La segreteria vede se il sync è fermo o in errore senza guardare i log
 * del PC della clinica. `stale` è true quando l'ultimo giro è troppo
 * vecchio (default 2 minuti): con intervallo 30 s segnala un problema.
 */

interface SyncLogRow {
  id: number;
  source: string;
  started_at: Date;
  finished_at: Date | null;
  status: string;
  appointments_read: number;
  patients_created: number;
  patients_updated: number;
  patients_skipped: number;
  patients_cancelled: number;
  patients_moved: number;
  error_message: string | null;
}

const syncIntervalMs = (() => {
  const parsed = Number(process.env.MEDISTUDIO_SYNC_INTERVAL_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30_000;
})();

const staleAfterMs = (() => {
  const parsed = Number(process.env.MEDISTUDIO_SYNC_STALE_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120_000;
})();

export function setupSyncRoutes() {
  // Ultimo esito del sync + eventuali segnalazioni da gestire.
  router.get(
    "/status",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (_req, res) => {
      try {
        const last = await queryOne<SyncLogRow>(
          `SELECT TOP (1) id, source, started_at, finished_at, status,
                  appointments_read, patients_created, patients_updated,
                  patients_skipped, patients_cancelled, patients_moved,
                  error_message
             FROM dbo.sync_log
            ORDER BY started_at DESC, id DESC`,
        );

        const pending = await queryOne<{ pending_events: number }>(
          `SELECT COUNT(*) AS pending_events
             FROM dbo.patients
            WHERE medistudio_event IS NOT NULL
              AND status IN ('prenotato', 'in_attesa', 'in_visita')`,
        );

        const reference = last?.finished_at ?? last?.started_at ?? null;
        const ageMs = reference ? Date.now() - reference.getTime() : null;

        res.json({
          source: "medistudio",
          intervalMs: syncIntervalMs,
          staleAfterMs,
          stale: ageMs === null || ageMs > staleAfterMs,
          ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
          pendingEvents: pending?.pending_events ?? 0,
          lastRun: last
            ? {
                id: last.id,
                startedAt: toUtcIso(last.started_at),
                finishedAt: toUtcIso(last.finished_at),
                status: last.status,
                appointmentsRead: last.appointments_read,
                patientsCreated: last.patients_created,
                patientsUpdated: last.patients_updated,
                patientsSkipped: last.patients_skipped,
                patientsCancelled: last.patients_cancelled,
                patientsMoved: last.patients_moved,
                errorMessage: last.error_message,
              }
            : null,
        });
      } catch (err: any) {
        console.error("[SYNC] Stato non disponibile:", err?.message || err);
        res.status(503).json({ error: "Stato sync non disponibile" });
      }
    },
  );

  // Presa visione di uno spostamento/disdetta segnalato da Medistudio.
  // Non tocca stato, numero o orario: toglie solo il badge.
  router.post(
    "/patients/:id/ack",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res) => {
      const id = String(req.params.id || "");
      if (!isUuid(id)) {
        res.status(400).json({ error: "Paziente non valido" });
        return;
      }

      try {
        const rows = await query<{ id: string }>(
          `UPDATE dbo.patients
              SET medistudio_event = NULL
            OUTPUT INSERTED.id
            WHERE id = @id AND medistudio_event IS NOT NULL`,
          { id },
        );
        if (rows.length === 0) {
          res.status(404).json({ error: "Nessuna segnalazione da chiudere" });
          return;
        }
        res.status(204).end();
      } catch (err: any) {
        console.error("[SYNC] Presa visione fallita:", err?.message || err);
        res.status(500).json({ error: "Errore interno del server" });
      }
    },
  );

  return router;
}
