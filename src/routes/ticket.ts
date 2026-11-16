import express from "express";
import crypto from "crypto";
import multer from "multer";
import { z } from "zod";
import { authenticateToken, authorizeRoles } from "./auth";
import { db, bucket } from "../firebase";
import { isSafeHttpsImageUrl } from "../lib/urls";
import { sanitizePlainText, sanitizePromoHtml } from "../lib/sanitize";

const router = express.Router();

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const ticketSchema = z
  .object({
    headerText: z.string().max(500).optional(),
    headerImageUrl: z
      .string()
      .max(2048)
      .refine((value) => value === "" || isSafeHttpsImageUrl(value), {
        message: "URL immagine non valido",
      })
      .optional(),
    promoHtml: z.string().max(100_000).optional(),
    footerText: z.string().max(1000).optional(),
    styleJson: z
      .object({
        primaryColor: z.string().regex(HEX_COLOR),
      })
      .strict()
      .optional(),
  })
  .strict();

const ALLOWED_IMAGE_TYPES = new Map<string, string>([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
    fields: 5,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      cb(new Error("Formato immagine non supportato"));
      return;
    }
    cb(null, true);
  },
});

const uploadSingleImage = (req: any, res: any, next: any) => {
  upload.single("image")(req, res, (err: any) => {
    if (err) {
      res.status(400).json({
        error: "File non valido: usa JPG, PNG, WEBP o GIF (max 5 MB)",
      });
      return;
    }
    next();
  });
};

export function setupTicketRoutes() {
  const tplRef = db.collection("ticketTemplates").doc("default");

  router.get(
    "/",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      try {
        const snap = await tplRef.get();
        if (!snap.exists) {
          return res.status(404).json({ error: "Template non trovato" });
        }
        return res.json(snap.data());
      } catch (err) {
        console.error("[TICKET] Errore GET template");
        return res.status(500).json({ error: "Errore server" });
      }
    },
  );

  router.put(
    "/",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (req: any, res: any) => {
      const parsed = ticketSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Dati template non validi" });
      }

      const data = parsed.data;
      const update: Record<string, any> = {};

      if (data.headerText !== undefined) {
        update.headerText = sanitizePlainText(data.headerText);
      }
      if (data.headerImageUrl !== undefined) {
        update.headerImageUrl = data.headerImageUrl.trim();
      }
      if (data.promoHtml !== undefined) {
        update.promoHtml = sanitizePromoHtml(data.promoHtml);
      }
      if (data.footerText !== undefined) {
        update.footerText = sanitizePlainText(data.footerText);
      }
      if (data.styleJson !== undefined) {
        update.styleJson = { primaryColor: data.styleJson.primaryColor };
      }

      if (Object.keys(update).length === 0) {
        return res.status(400).json({ error: "Nessun campo da aggiornare" });
      }

      try {
        await tplRef.set(update, { merge: true });
        const updated = await tplRef.get();
        return res.json(updated.data());
      } catch (err) {
        console.error("[TICKET] Errore PUT template");
        return res.status(500).json({ error: "Errore server" });
      }
    },
  );

  router.post(
    "/promo-image",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    uploadSingleImage,
    async (req: any, res: any) => {
      if (!req.file) {
        return res.status(400).json({ error: "Nessun file" });
      }

      const file = req.file;
      const extension = ALLOWED_IMAGE_TYPES.get(file.mimetype);
      if (!extension) {
        return res.status(400).json({ error: "Formato immagine non valido" });
      }

      const filename = `ticket-promos/${Date.now()}_${crypto.randomUUID()}.${extension}`;
      const fileRef = bucket.file(filename);

      try {
        await fileRef.save(file.buffer, {
          resumable: false,
          contentType: file.mimetype,
          public: true,
          metadata: {
            cacheControl: "public, max-age=31536000",
          },
        });

        const publicUrl = `https://storage.googleapis.com/${bucket.name}/${filename}`;
        return res.json({ url: publicUrl });
      } catch (err) {
        console.error("[TICKET] Errore upload immagine");
        return res.status(500).json({ error: "Upload failed" });
      }
    },
  );

  return router;
}
