"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.setupTicketRoutes = setupTicketRoutes;
const express_1 = __importDefault(require("express"));
const crypto_1 = __importDefault(require("crypto"));
const path_1 = __importDefault(require("path"));
const fs_1 = require("fs");
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const auth_1 = require("./auth");
const db_1 = require("../db");
const rows_1 = require("../lib/rows");
const uploads_1 = require("../lib/uploads");
const urls_1 = require("../lib/urls");
const sanitize_1 = require("../lib/sanitize");
const router = express_1.default.Router();
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const ticketSchema = zod_1.z
    .object({
    headerText: zod_1.z.string().max(500).optional(),
    headerImageUrl: zod_1.z
        .string()
        .max(2048)
        .refine((value) => value === "" || (0, urls_1.isSafeHttpsImageUrl)(value), {
        message: "URL immagine non valido",
    })
        .optional(),
    promoHtml: zod_1.z.string().max(100000).optional(),
    footerText: zod_1.z.string().max(1000).optional(),
    styleJson: zod_1.z
        .object({
        primaryColor: zod_1.z.string().regex(HEX_COLOR),
    })
        .strict()
        .optional(),
})
    .strict();
const ALLOWED_IMAGE_TYPES = new Map([
    ["image/jpeg", "jpg"],
    ["image/png", "png"],
    ["image/webp", "webp"],
    ["image/gif", "gif"],
]);
const upload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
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
const uploadSingleImage = (req, res, next) => {
    upload.single("image")(req, res, (err) => {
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
function getTicket() {
    return __awaiter(this, void 0, void 0, function* () {
        const row = yield (0, db_1.queryOne)(TICKET_SELECT);
        return row ? (0, rows_1.mapTicket)(row) : null;
    });
}
function setupTicketRoutes() {
    router.get("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (_req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const ticket = yield getTicket();
            if (!ticket) {
                return res.status(404).json({ error: "Template non trovato" });
            }
            return res.json(ticket);
        }
        catch (err) {
            console.error("[TICKET] Errore GET template:", err === null || err === void 0 ? void 0 : err.message);
            return res.status(500).json({ error: "Errore server" });
        }
    }));
    router.put("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = ticketSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Dati template non validi" });
        }
        const data = parsed.data;
        const sets = [];
        const params = {};
        if (data.headerText !== undefined) {
            sets.push("header_text = @header_text");
            params.header_text = (0, sanitize_1.sanitizePlainText)(data.headerText);
        }
        if (data.headerImageUrl !== undefined) {
            sets.push("header_image_url = @header_image_url");
            params.header_image_url = data.headerImageUrl.trim();
        }
        if (data.promoHtml !== undefined) {
            sets.push("promo_html = @promo_html");
            params.promo_html = (0, sanitize_1.sanitizePromoHtml)(data.promoHtml);
        }
        if (data.footerText !== undefined) {
            sets.push("footer_text = @footer_text");
            params.footer_text = (0, sanitize_1.sanitizePlainText)(data.footerText);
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
            yield (0, db_1.query)(`IF NOT EXISTS (SELECT 1 FROM dbo.ticket_templates WHERE id = 1)
             INSERT INTO dbo.ticket_templates (id) VALUES (1);`);
            yield (0, db_1.query)(`UPDATE dbo.ticket_templates SET ${sets.join(", ")} WHERE id = 1`, params);
            const updated = yield getTicket();
            return res.json(updated);
        }
        catch (err) {
            console.error("[TICKET] Errore PUT template:", err === null || err === void 0 ? void 0 : err.message);
            return res.status(500).json({ error: "Errore server" });
        }
    }));
    router.post("/promo-image", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), uploadSingleImage, (req, res) => __awaiter(this, void 0, void 0, function* () {
        if (!req.file) {
            return res.status(400).json({ error: "Nessun file" });
        }
        const file = req.file;
        const extension = ALLOWED_IMAGE_TYPES.get(file.mimetype);
        if (!extension) {
            return res.status(400).json({ error: "Formato immagine non valido" });
        }
        // Nome casuale e cartella fissa: nessun percorso controllato dal client.
        const relativePath = `ticket-promos/${Date.now()}_${crypto_1.default.randomUUID()}.${extension}`;
        const targetPath = path_1.default.join(uploads_1.UPLOADS_DIR, relativePath);
        try {
            yield fs_1.promises.mkdir(path_1.default.dirname(targetPath), { recursive: true });
            yield fs_1.promises.writeFile(targetPath, file.buffer);
            const publicUrl = `${(0, uploads_1.publicBaseUrl)()}/uploads/${relativePath}`;
            return res.json({ url: publicUrl });
        }
        catch (err) {
            console.error("[TICKET] Errore upload immagine:", err === null || err === void 0 ? void 0 : err.message);
            return res.status(500).json({ error: "Upload failed" });
        }
    }));
    return router;
}
