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
exports.authenticateToken = void 0;
exports.verifyToken = verifyToken;
exports.authorizeRoles = authorizeRoles;
const express_1 = __importDefault(require("express"));
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const zod_1 = require("zod");
const db_1 = require("../db");
const dates_1 = require("../lib/dates");
const config_1 = require("../config");
const router = express_1.default.Router();
// Hash di comodo usato quando l'utente non esiste: mantiene il tempo di
// risposta simile a quello di una password sbagliata.
const DUMMY_PASSWORD_HASH = bcryptjs_1.default.hashSync("allmed-dummy-password", 10);
const loginSchema = zod_1.z
    .object({
    username: zod_1.z.string().trim().min(1).max(100),
    password: zod_1.z.string().min(1).max(200),
})
    .strict();
/** Verifica un JWT e restituisce il payload applicativo, oppure null. */
function verifyToken(token) {
    try {
        const payload = jsonwebtoken_1.default.verify(token, config_1.config.jwtSecret);
        if (typeof payload.id !== "string" ||
            typeof payload.username !== "string" ||
            typeof payload.role !== "string" ||
            typeof payload.exp !== "number") {
            return null;
        }
        return {
            id: payload.id,
            username: payload.username,
            role: payload.role,
            exp: payload.exp,
        };
    }
    catch (_a) {
        return null;
    }
}
// Endpoint di login
router.post("/login", (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(401).json({ error: "Credenziali non valide" });
    }
    const { username, password } = parsed.data;
    try {
        const user = yield (0, db_1.queryOne)(`SELECT id, username, password_hash, role, avatar_url
         FROM dbo.admins
        WHERE username = @username`, { username });
        const passwordHash = typeof (user === null || user === void 0 ? void 0 : user.password_hash) === "string"
            ? user.password_hash
            : DUMMY_PASSWORD_HASH;
        const validPassword = yield bcryptjs_1.default.compare(password, passwordHash);
        if (!user ||
            !validPassword ||
            typeof user.role !== "string" ||
            typeof user.username !== "string") {
            return res.status(401).json({ error: "Credenziali non valide" });
        }
        const token = jsonwebtoken_1.default.sign({
            id: user.id,
            username: user.username,
            role: user.role,
        }, config_1.config.jwtSecret, { expiresIn: config_1.config.jwtExpiresIn });
        return res.json({ token });
    }
    catch (err) {
        // Nessun dettaglio interno nella risposta al client.
        console.error("[AUTH] Errore login:", (err === null || err === void 0 ? void 0 : err.message) || err);
        return res.status(500).json({ error: "Errore nel server" });
    }
}));
// Middleware per proteggere le rotte
const authenticateToken = (req, res, next) => {
    const header = req.header("Authorization");
    if (typeof header !== "string" || !header.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Autenticazione richiesta" });
    }
    const user = verifyToken(header.slice("Bearer ".length).trim());
    if (!user) {
        return res.status(401).json({ error: "Sessione non valida o scaduta" });
    }
    req.user = user;
    next();
};
exports.authenticateToken = authenticateToken;
// Middleware di autorizzazione
function authorizeRoles(...allowed) {
    return (req, res, next) => {
        var _a;
        const role = (_a = req.user) === null || _a === void 0 ? void 0 : _a.role;
        if (!allowed.includes(role)) {
            res.status(403).json({ error: "Permesso negato" });
            return;
        }
        next();
    };
}
// Restituisce il profilo dell'utente loggato
router.get("/me", exports.authenticateToken, (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const adminId = req.user.id;
        if (!(0, dates_1.isUuid)(adminId)) {
            res.status(404).json({ error: "Utente non trovato" });
            return;
        }
        const user = yield (0, db_1.queryOne)(`SELECT username, avatar_url
           FROM dbo.admins
          WHERE id = @id`, { id: adminId });
        if (!user) {
            res.status(404).json({ error: "Utente non trovato" });
            return;
        }
        res.json(Object.assign({ name: user.username }, (user.avatar_url ? { avatarUrl: user.avatar_url } : {})));
    }
    catch (err) {
        console.error("[AUTH] Errore in GET /auth/me:", (err === null || err === void 0 ? void 0 : err.message) || err);
        res.status(500).json({ error: "Errore del server" });
    }
}));
exports.default = router;
