"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const http_1 = require("http");
const socket_io_1 = require("socket.io");
const config_1 = require("./config");
const db_1 = require("./db");
const uploads_1 = require("./lib/uploads");
const patients_1 = require("./routes/patients");
const doctors_1 = require("./routes/doctors");
const ping_1 = require("./routes/ping");
const auth_1 = __importStar(require("./routes/auth"));
const ticket_1 = require("./routes/ticket");
const whatsapp_1 = require("./routes/whatsapp");
const marketing_1 = require("./routes/marketing");
const sync_1 = require("./routes/sync");
const realtime_1 = require("./realtime");
const rateLimit_1 = require("./middleware/rateLimit");
const whatsapp_scheduler_1 = require("./whatsapp-scheduler");
const day_rollover_1 = require("./day-rollover");
const app = (0, express_1.default)();
if (config_1.config.trustProxy) {
    app.set("trust proxy", 1);
}
app.disable("x-powered-by");
app.use((0, helmet_1.default)({
    // L'API serve JSON e immagini, non pagine HTML: la CSP vive
    // nell'hosting Firebase del frontend.
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
}));
const corsOptions = {
    origin: (origin, callback) => {
        callback(null, (0, config_1.isOriginAllowed)(origin));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: false,
    maxAge: 86400,
};
app.use((0, cors_1.default)(corsOptions));
// Immagini del ticket salvate su disco (on-prem, niente Firebase Storage).
app.use("/uploads", express_1.default.static(uploads_1.UPLOADS_DIR, {
    dotfiles: "deny",
    index: false,
    maxAge: "1h",
}));
app.use(rateLimit_1.apiLimiter);
app.use(express_1.default.json({ limit: "1mb" }));
app.use(express_1.default.urlencoded({ extended: false, limit: "100kb" }));
app.use("/auth/login", rateLimit_1.loginLimiter);
app.use("/whatsapp/send", rateLimit_1.whatsappSendLimiter);
app.use("/patients", (0, patients_1.setupPatientRoutes)());
app.use("/doctors", (0, doctors_1.setupDoctorRoutes)());
app.use("/auth", auth_1.default);
app.use("/ticket", (0, ticket_1.setupTicketRoutes)());
app.use("/whatsapp", (0, whatsapp_1.setupWhatsappRoutes)());
app.use("/sync", (0, sync_1.setupSyncRoutes)());
app.use("/", (0, marketing_1.setupMarketingRoutes)()); // /r/:trackingId (pubblico) e /marketing/stats (protetto)
app.use("/ping", (0, ping_1.setupPingRoutes)());
// 404 JSON: nessuna pagina di errore Express con stack trace.
app.use((_req, res) => {
    res.status(404).json({ error: "Risorsa non trovata" });
});
// Error handler centralizzato: log lato server, risposta generica al client.
app.use((err, _req, res, _next) => {
    console.error("[HTTP] Errore non gestito:", (err === null || err === void 0 ? void 0 : err.message) || err);
    if (res.headersSent) {
        return;
    }
    const status = typeof (err === null || err === void 0 ? void 0 : err.status) === "number" && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
    res.status(status).json({
        error: status === 500 ? "Errore interno del server" : "Richiesta non valida",
    });
});
// Creiamo il server HTTP e WebSocket
const httpServer = (0, http_1.createServer)(app);
const io = new socket_io_1.Server(httpServer, {
    cors: {
        origin: (origin, callback) => {
            callback(null, (0, config_1.isOriginAllowed)(origin));
        },
        methods: ["GET", "POST"],
        credentials: false,
    },
    // I messaggi client sono piccoli: 100 KB sono più che sufficienti.
    maxHttpBufferSize: 100000,
});
// Handshake autenticato: nessuna connessione senza JWT valido.
io.use((socket, next) => {
    var _a;
    const authToken = (_a = socket.handshake.auth) === null || _a === void 0 ? void 0 : _a.token;
    const header = socket.handshake.headers.authorization;
    const bearerToken = typeof header === "string" && header.startsWith("Bearer ")
        ? header.slice("Bearer ".length).trim()
        : undefined;
    const token = typeof authToken === "string" && authToken.length > 0
        ? authToken
        : bearerToken;
    const user = token ? (0, auth_1.verifyToken)(token) : null;
    if (!user || user.exp * 1000 <= Date.now()) {
        next(new Error("unauthorized"));
        return;
    }
    socket.data.user = user;
    socket.data.role = user.role;
    next();
});
if (!config_1.config.realtimeDisabled) {
    (0, realtime_1.initRealtime)(io);
    if (process.env.DAY_ROLLOVER_DISABLED !== "1") {
        (0, day_rollover_1.startDayRollover)();
    }
    if (process.env.WHATSAPP_SCHEDULER_DISABLED !== "1") {
        (0, whatsapp_scheduler_1.startWhatsappScheduler)();
    }
}
io.on("connection", (socket) => {
    const user = socket.data.user;
    if (!user) {
        socket.disconnect(true);
        return;
    }
    console.log(`[WS] Client connesso (${user.role})`);
    // La connessione non può sopravvivere al token: alla scadenza il socket
    // viene chiuso e il client deve rifare il login.
    const expiresInMs = user.exp * 1000 - Date.now();
    const expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(expiresInMs, 1000));
    // Lista medici necessaria a segreteria, sala d'attesa e medico.
    // `last_patient` (nome paziente) solo ad admin e segreteria.
    socket.emit("doctorsSnapshot", (0, realtime_1.getDoctorsSnapshot)((0, realtime_1.canSeeLastPatient)(user.role)));
    socket.on("joinSegreteria", () => {
        if (user.role !== "admin" && user.role !== "segreteria") {
            return;
        }
        socket.join("segreteria");
        socket.emit("patientsSnapshot", (0, realtime_1.getPatientsSnapshot)());
    });
    socket.on("joinSala", () => {
        if (user.role !== "admin" &&
            user.role !== "segreteria" &&
            user.role !== "sala-attesa" &&
            user.role !== "medico") {
            return;
        }
        socket.join("sala-attesa");
        socket.emit("salaSnapshot", (0, realtime_1.getSalaSnapshot)());
    });
    socket.on("joinStudio", (studyId) => {
        if (user.role !== "admin" &&
            user.role !== "segreteria" &&
            user.role !== "medico") {
            return;
        }
        const study = (0, realtime_1.normalizeStudyKey)(studyId);
        if (!/^[A-Za-z0-9_-]{1,20}$/.test(study)) {
            return;
        }
        socket.join(`studio-${study}`);
        socket.emit("studioSnapshot", (0, realtime_1.getStudioSnapshot)(study));
    });
    socket.on("disconnect", () => {
        clearTimeout(expiryTimer);
        console.log(`[WS] Client disconnesso (${user.role})`);
    });
});
httpServer.listen(config_1.config.port, config_1.config.host, () => {
    console.log(`🚀 Server WebSocket attivo su ${config_1.config.host}:${config_1.config.port}`);
});
// Shutdown controllato: ferma il polling e chiude il pool SQL.
let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown)
        return;
    shuttingDown = true;
    console.log(`[SERVER] ${signal}: chiusura in corso...`);
    (0, realtime_1.stopRealtime)();
    (0, day_rollover_1.stopDayRollover)();
    (0, whatsapp_scheduler_1.stopWhatsappScheduler)();
    io.close();
    httpServer.close(() => {
        void (0, db_1.closePool)().finally(() => process.exit(0));
    });
    // Non lasciare il processo appeso a connessioni keep-alive.
    setTimeout(() => process.exit(1), 10000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
