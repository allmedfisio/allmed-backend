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
const firebase_1 = require("../firebase");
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
// Helper: esegue una promise con timeout (protegge da query Firestore bloccate)
function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            console.error(`[TIMEOUT] ${label} dopo ${ms}ms`);
            reject(new Error(`Timeout dopo ${ms}ms su ${label}`));
        }, ms);
        promise
            .then((val) => {
            clearTimeout(timer);
            resolve(val);
        })
            .catch((err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}
// Funzione helper: esegue la query Firestore per il login con retry automatico
// in caso di PERMISSION_DENIED (token OAuth2 scaduto)
function queryAdminsByUsername(username) {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            return yield withTimeout(firebase_1.db.collection("admins").where("username", "==", username).get(), 15000, "Firestore query admins");
        }
        catch (err) {
            if ((0, firebase_1.isPermissionDenied)(err)) {
                console.warn("⚠️ Firestore auth scaduta, tentativo recovery...");
                const recovered = yield (0, firebase_1.recoverFirestoreAuth)();
                if (recovered) {
                    console.log("🔄 Recovery riuscito, riprovo la query...");
                    return yield withTimeout(firebase_1.db.collection("admins").where("username", "==", username).get(), 15000, "Firestore query admins (retry dopo recovery)");
                }
                console.error("❌ Recovery fallito");
            }
            throw err;
        }
    });
}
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
    var _a;
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(401).json({ error: "Credenziali non valide" });
    }
    const { username, password } = parsed.data;
    try {
        const snapshot = yield queryAdminsByUsername(username);
        const userDoc = snapshot.empty ? null : snapshot.docs[0];
        const user = (_a = userDoc === null || userDoc === void 0 ? void 0 : userDoc.data()) !== null && _a !== void 0 ? _a : null;
        const passwordHash = typeof (user === null || user === void 0 ? void 0 : user.password) === "string"
            ? user.password
            : DUMMY_PASSWORD_HASH;
        const validPassword = yield bcryptjs_1.default.compare(password, passwordHash);
        if (!userDoc ||
            !user ||
            !validPassword ||
            typeof user.role !== "string" ||
            typeof user.username !== "string") {
            return res.status(401).json({ error: "Credenziali non valide" });
        }
        const token = jsonwebtoken_1.default.sign({
            id: userDoc.id,
            username: user.username,
            role: user.role,
        }, config_1.config.jwtSecret, { expiresIn: config_1.config.jwtExpiresIn });
        return res.json({ token });
    }
    catch (err) {
        // Nessun dettaglio interno nella risposta al client.
        console.error("[AUTH] Errore login:", (err === null || err === void 0 ? void 0 : err.code) || (err === null || err === void 0 ? void 0 : err.message) || err);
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
        const userDoc = yield firebase_1.db.collection("admins").doc(adminId).get();
        if (!userDoc.exists) {
            res.status(404).json({ error: "Utente non trovato" });
            return;
        }
        const { username, avatarUrl } = userDoc.data();
        res.json({ name: username, avatarUrl });
    }
    catch (err) {
        console.error("[AUTH] Errore in GET /auth/me");
        res.status(500).json({ error: "Errore del server" });
    }
}));
exports.default = router;
