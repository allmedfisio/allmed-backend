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
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const auth_1 = require("./auth");
const firebase_1 = require("../firebase");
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
function setupTicketRoutes() {
    const tplRef = firebase_1.db.collection("ticketTemplates").doc("default");
    router.get("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const snap = yield tplRef.get();
            if (!snap.exists) {
                return res.status(404).json({ error: "Template non trovato" });
            }
            return res.json(snap.data());
        }
        catch (err) {
            console.error("[TICKET] Errore GET template");
            return res.status(500).json({ error: "Errore server" });
        }
    }));
    router.put("/", auth_1.authenticateToken, (0, auth_1.authorizeRoles)("admin", "segreteria"), (req, res) => __awaiter(this, void 0, void 0, function* () {
        const parsed = ticketSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Dati template non validi" });
        }
        const data = parsed.data;
        const update = {};
        if (data.headerText !== undefined) {
            update.headerText = (0, sanitize_1.sanitizePlainText)(data.headerText);
        }
        if (data.headerImageUrl !== undefined) {
            update.headerImageUrl = data.headerImageUrl.trim();
        }
        if (data.promoHtml !== undefined) {
            update.promoHtml = (0, sanitize_1.sanitizePromoHtml)(data.promoHtml);
        }
        if (data.footerText !== undefined) {
            update.footerText = (0, sanitize_1.sanitizePlainText)(data.footerText);
        }
        if (data.styleJson !== undefined) {
            update.styleJson = { primaryColor: data.styleJson.primaryColor };
        }
        if (Object.keys(update).length === 0) {
            return res.status(400).json({ error: "Nessun campo da aggiornare" });
        }
        try {
            yield tplRef.set(update, { merge: true });
            const updated = yield tplRef.get();
            return res.json(updated.data());
        }
        catch (err) {
            console.error("[TICKET] Errore PUT template");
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
        const filename = `ticket-promos/${Date.now()}_${crypto_1.default.randomUUID()}.${extension}`;
        const fileRef = firebase_1.bucket.file(filename);
        try {
            yield fileRef.save(file.buffer, {
                resumable: false,
                contentType: file.mimetype,
                public: true,
                metadata: {
                    cacheControl: "public, max-age=31536000",
                },
            });
            const publicUrl = `https://storage.googleapis.com/${firebase_1.bucket.name}/${filename}`;
            return res.json({ url: publicUrl });
        }
        catch (err) {
            console.error("[TICKET] Errore upload immagine");
            return res.status(500).json({ error: "Upload failed" });
        }
    }));
    return router;
}
