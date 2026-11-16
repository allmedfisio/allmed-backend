import express from "express";
import { db, isPermissionDenied, recoverFirestoreAuth } from "../firebase";

const router = express.Router();

export function setupPingRoutes() {
  // Ping base
  router.get("/", async (req, res) => {
    res.status(200).send("pong");
  });

  // Health check con test Firestore + auto-recovery su auth scaduta
  router.get("/health", async (req, res) => {
    try {
      const t0 = Date.now();
      await db.collection("admins").limit(1).get();
      const firestoreMs = Date.now() - t0;

      res.json({
        status: "ok",
        firestore: {
          reachable: true,
          responseMs: firestoreMs,
        },
        uptime: process.uptime(),
      });
    } catch (err: any) {
      console.error(
        "[HEALTH] /ping/health Firestore error:",
        err?.code || err?.message,
      );

      if (isPermissionDenied(err)) {
        console.warn("[HEALTH] Rilevato PERMISSION_DENIED, avvio recovery...");
        recoverFirestoreAuth().then((ok) => {
          console.log("[HEALTH] Recovery", ok ? "riuscito ✅" : "fallito ❌");
        });
      }

      // Nessun dettaglio interno (codici, messaggi, conteggi) verso l'esterno.
      res.status(503).json({
        status: "error",
        firestore: {
          reachable: false,
        },
      });
    }
  });

  return router;
}
