import express from "express";
import { queryOne } from "../db";

const router = express.Router();

export function setupPingRoutes() {
  // Ping base
  router.get("/", async (_req, res) => {
    res.status(200).send("pong");
  });

  // Health check: verifica che AllMedDB risponda.
  router.get("/health", async (_req, res) => {
    try {
      const startedAt = Date.now();
      await queryOne(`SELECT TOP (1) id FROM dbo.admins`);
      const responseMs = Date.now() - startedAt;

      res.json({
        status: "ok",
        database: {
          reachable: true,
          responseMs,
        },
        uptime: process.uptime(),
      });
    } catch (err: any) {
      console.error("[HEALTH] Errore database:", err?.message || err);

      // Nessun dettaglio interno (codici, messaggi, conteggi) verso l'esterno.
      res.status(503).json({
        status: "error",
        database: {
          reachable: false,
        },
      });
    }
  });

  return router;
}
