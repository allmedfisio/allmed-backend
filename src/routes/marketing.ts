import { Router } from "express";
import { authenticateToken, authorizeRoles } from "./auth";
import { db } from "../firebase";
import { isSafeLandingUrl } from "../lib/urls";

const FALLBACK_URL = "https://www.allmedfisio.it/";

export function setupMarketingRoutes(): Router {
  const router = Router();

  /* ── GET /r/:patientSlug/:shortHash — click redirect (PUBBLICO) ── */
  router.get("/r/:patientSlug/:shortHash", async (req: any, res: any) => {
    try {
      const { shortHash } = req.params;

      if (
        typeof shortHash !== "string" ||
        !/^[a-f0-9]{8,64}$/i.test(shortHash)
      ) {
        res.redirect(302, FALLBACK_URL);
        return;
      }

      const snapshot = await db
        .collection("whatsapp_messages")
        .where("short_hash", "==", shortHash)
        .limit(1)
        .get();

      if (!snapshot.empty) {
        const doc = snapshot.docs[0];
        const data = doc.data();

        // Data minimization: registriamo il click, non IP e user-agent.
        if (!data["clicked_at"]) {
          await doc.ref.update({
            clicked_at: new Date().toISOString(),
          });
          console.log("[MARKETING] Click registrato");
        }

        const target = isSafeLandingUrl(data["landing_link"])
          ? data["landing_link"]
          : FALLBACK_URL;
        res.redirect(302, target);
        return;
      }

      res.redirect(302, FALLBACK_URL);
    } catch (error: any) {
      console.error("[MARKETING] Errore redirect tracking");
      res.redirect(302, FALLBACK_URL);
    }
  });

  /* ── GET /marketing/stats — statistiche messaggi WhatsApp (PROTETTO) ── */
  router.get(
    "/marketing/stats",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      try {
        const requestedDays = parseInt(req.query.days as string, 10);
        const days =
          Number.isFinite(requestedDays) && requestedDays > 0
            ? Math.min(requestedDays, 365)
            : 30;

        const allSnapshot = await db
          .collection("whatsapp_messages")
          .orderBy("sent_at", "desc")
          .limit(5000)
          .get();

        const allMessages: any[] = allSnapshot.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
        }));

        const total_sent = allMessages.length;
        const total_clicked = allMessages.filter((m) => m.clicked_at).length;
        const click_rate =
          total_sent > 0 ? (total_clicked / total_sent) * 100 : 0;

        const now = new Date();
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);

        const dayMap: Record<string, { sent: number; clicked: number }> = {};

        for (let d = new Date(cutoff); d <= now; d.setDate(d.getDate() + 1)) {
          const key = d.toISOString().slice(0, 10);
          dayMap[key] = { sent: 0, clicked: 0 };
        }

        for (const msg of allMessages) {
          const sentDate = msg.sent_at?.slice(0, 10);
          if (sentDate && dayMap[sentDate]) {
            dayMap[sentDate].sent++;
            if (msg.clicked_at) {
              dayMap[sentDate].clicked++;
            }
          }
        }

        const by_day = Object.entries(dayMap).map(([date, counts]) => ({
          date,
          ...counts,
        }));

        const recent = allMessages.slice(0, 20).map((m: any) => ({
          patient_name: m.patient_name,
          phone: m.phone,
          sent_at: m.sent_at,
          clicked_at: m.clicked_at || null,
        }));

        res.json({
          total_sent,
          total_clicked,
          click_rate: Math.round(click_rate * 10) / 10,
          by_day,
          recent,
        });
      } catch (error: any) {
        console.error("[MARKETING] Errore stats:", error?.message);
        res.status(500).json({ error: "Errore nel server" });
      }
    },
  );

  return router;
}
