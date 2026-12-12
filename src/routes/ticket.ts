import express from "express";
import crypto from "crypto";
import path from "path";
import { promises as fs } from "fs";
import multer from "multer";
import { z } from "zod";
import { authenticateToken, authorizeRoles } from "./auth";
import { query, queryOne } from "../db";
import { mapTicket, TicketDto, TicketRow } from "../lib/rows";
import { publicBaseUrl, UPLOADS_DIR } from "../lib/uploads";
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

const TICKET_SELECT = `
  SELECT header_image_url, header_text, footer_text, promo_html, style_json
    FROM dbo.ticket_templates
   WHERE id = 1`;

async function getTicket(): Promise<TicketDto | null> {
  const row = await queryOne<TicketRow>(TICKET_SELECT);
  return row ? mapTicket(row) : null;
}

export function setupTicketRoutes() {
  router.get(
    "/",
    authenticateToken,
    authorizeRoles("admin", "segreteria"),
    async (_req: any, res: any) => {
      try {
        const ticket = await getTicket();
        if (!ticket) {
          return res.status(404).json({ error: "Template non trovato" });
        }
        return res.json(ticket);
      } catch (err: any) {
        console.error("[TICKET] Errore GET template:", err?.message);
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
      const sets: string[] = [];
      const params: Record<string, string> = {};

      if (data.headerText !== undefined) {
        sets.push("header_text = @header_text");
        params.header_text = sanitizePlainText(data.headerText);
      }
      if (data.headerImageUrl !== undefined) {
        sets.push("header_image_url = @header_image_url");
        params.header_image_url = data.headerImageUrl.trim();
      }
      if (data.promoHtml !== undefined) {
        sets.push("promo_html = @promo_html");
        params.promo_html = sanitizePromoHtml(data.promoHtml);
      }
      if (data.footerText !== undefined) {
        sets.push("footer_text = @footer_text");
        params.footer_text = sanitizePlainText(data.footerText);
      }
      if (data.styleJson !== undefined) {
        sets.push("style_json = @style_json");
        params.style_json = JSON.stringify({
          primaryColor: data.styleJson.primaryColor,
        });
      }

      if (sets.length === 0) {
        return res.status(400).json({ error: "Nessun campo da aggiornare" });
      }

      sets.push("updated_at = SYSUTCDATETIME()");

      try {
        // Upsert della riga unica: se lo schema è stato eseguito la riga
        // esiste già; questo copre anche un DB creato a mano.
        await query(
          `IF NOT EXISTS (SELECT 1 FROM dbo.ticket_templates WHERE id = 1)
             INSERT INTO dbo.ticket_templates (id) VALUES (1);`,
        );

        await query(
          `UPDATE dbo.ticket_templates SET ${sets.join(", ")} WHERE id = 1`,
          params,
        );

        const updated = await getTicket();
        return res.json(updated);
      } catch (err: any) {
        console.error("[TICKET] Errore PUT template:", err?.message);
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

      // Nome casuale e cartella fissa: nessun percorso controllato dal client.
      const relativePath = `ticket-promos/${Date.now()}_${crypto.randomUUID()}.${extension}`;
      const targetPath = path.join(UPLOADS_DIR, relativePath);

      try {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, file.buffer);

        const publicUrl = `${publicBaseUrl()}/uploads/${relativePath}`;
        return res.json({ url: publicUrl });
      } catch (err: any) {
        console.error("[TICKET] Errore upload immagine:", err?.message);
        return res.status(500).json({ error: "Upload failed" });
      }
    },
  );

  return router;
}
