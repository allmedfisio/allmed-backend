import express from "express";
import cors from "cors";
import helmet from "helmet";
import { createServer } from "http";
import { Server } from "socket.io";
import { config, isOriginAllowed } from "./config";
import { closePool } from "./db";
import { UPLOADS_DIR } from "./lib/uploads";
import { setupPatientRoutes } from "./routes/patients";
import { setupDoctorRoutes } from "./routes/doctors";
import { setupPingRoutes } from "./routes/ping";
import authRoutes, { JwtUser, verifyToken } from "./routes/auth";
import { setupTicketRoutes } from "./routes/ticket";
import { setupWhatsappRoutes } from "./routes/whatsapp";
import { setupMarketingRoutes } from "./routes/marketing";
import { setupSyncRoutes } from "./routes/sync";
import {
  canSeeLastPatient,
  getDoctorsSnapshot,
  getPatientsSnapshot,
  getSalaSnapshot,
  getStudioSnapshot,
  initRealtime,
  normalizeStudyKey,
  stopRealtime,
} from "./realtime";
import {
  apiLimiter,
  loginLimiter,
  whatsappSendLimiter,
} from "./middleware/rateLimit";
import {
  startWhatsappScheduler,
  stopWhatsappScheduler,
} from "./whatsapp-scheduler";
import { startDayRollover, stopDayRollover } from "./day-rollover";

const app = express();

if (config.trustProxy) {
  app.set("trust proxy", 1);
}
app.disable("x-powered-by");

app.use(
  helmet({
    // L'API serve JSON e immagini, non pagine HTML: la CSP vive
    // nell'hosting Firebase del frontend.
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    callback(null, isOriginAllowed(origin));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: false,
  maxAge: 86400,
};
app.use(cors(corsOptions));

// Immagini del ticket salvate su disco (on-prem, niente Firebase Storage).
app.use(
  "/uploads",
  express.static(UPLOADS_DIR, {
    dotfiles: "deny",
    index: false,
    maxAge: "1h",
  }),
);

app.use(apiLimiter);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "100kb" }));

app.use("/auth/login", loginLimiter);
app.use("/whatsapp/send", whatsappSendLimiter);

app.use("/patients", setupPatientRoutes());
app.use("/doctors", setupDoctorRoutes());
app.use("/auth", authRoutes);
app.use("/ticket", setupTicketRoutes());
app.use("/whatsapp", setupWhatsappRoutes());
app.use("/sync", setupSyncRoutes());
app.use("/", setupMarketingRoutes()); // /r/:trackingId (pubblico) e /marketing/stats (protetto)
app.use("/ping", setupPingRoutes());

// 404 JSON: nessuna pagina di errore Express con stack trace.
app.use((_req, res) => {
  res.status(404).json({ error: "Risorsa non trovata" });
});

// Error handler centralizzato: log lato server, risposta generica al client.
app.use(
  (
    err: any,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    console.error("[HTTP] Errore non gestito:", err?.message || err);
    if (res.headersSent) {
      return;
    }
    const status =
      typeof err?.status === "number" && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
    res.status(status).json({
      error:
        status === 500 ? "Errore interno del server" : "Richiesta non valida",
    });
  },
);

// Creiamo il server HTTP e WebSocket
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: (origin, callback) => {
      callback(null, isOriginAllowed(origin));
    },
    methods: ["GET", "POST"],
    credentials: false,
  },
  // I messaggi client sono piccoli: 100 KB sono più che sufficienti.
  maxHttpBufferSize: 100_000,
});

// Handshake autenticato: nessuna connessione senza JWT valido.
io.use((socket, next) => {
  const authToken = socket.handshake.auth?.token;
  const header = socket.handshake.headers.authorization;
  const bearerToken =
    typeof header === "string" && header.startsWith("Bearer ")
      ? header.slice("Bearer ".length).trim()
      : undefined;

  const token =
    typeof authToken === "string" && authToken.length > 0
      ? authToken
      : bearerToken;

  const user = token ? verifyToken(token) : null;
  if (!user || user.exp * 1000 <= Date.now()) {
    next(new Error("unauthorized"));
    return;
  }

  socket.data.user = user;
  socket.data.role = user.role;
  next();
});

if (!config.realtimeDisabled) {
  initRealtime(io);
  if (process.env.DAY_ROLLOVER_DISABLED !== "1") {
    startDayRollover();
  }
  if (process.env.WHATSAPP_SCHEDULER_DISABLED !== "1") {
    startWhatsappScheduler();
  }
}

io.on("connection", (socket) => {
  const user = socket.data.user as JwtUser | undefined;
  if (!user) {
    socket.disconnect(true);
    return;
  }

  console.log(`[WS] Client connesso (${user.role})`);

  // La connessione non può sopravvivere al token: alla scadenza il socket
  // viene chiuso e il client deve rifare il login.
  const expiresInMs = user.exp * 1000 - Date.now();
  const expiryTimer = setTimeout(
    () => socket.disconnect(true),
    Math.max(expiresInMs, 1000),
  );

  // Lista medici necessaria a segreteria, sala d'attesa e medico.
  // `last_patient` (nome paziente) solo ad admin e segreteria.
  socket.emit(
    "doctorsSnapshot",
    getDoctorsSnapshot(canSeeLastPatient(user.role)),
  );

  socket.on("joinSegreteria", () => {
    if (user.role !== "admin" && user.role !== "segreteria") {
      return;
    }
    socket.join("segreteria");
    socket.emit("patientsSnapshot", getPatientsSnapshot());
  });

  socket.on("joinSala", () => {
    if (
      user.role !== "admin" &&
      user.role !== "segreteria" &&
      user.role !== "sala-attesa" &&
      user.role !== "medico"
    ) {
      return;
    }
    socket.join("sala-attesa");
    socket.emit("salaSnapshot", getSalaSnapshot());
  });

  socket.on("joinStudio", (studyId: unknown) => {
    if (
      user.role !== "admin" &&
      user.role !== "segreteria" &&
      user.role !== "medico"
    ) {
      return;
    }

    const study = normalizeStudyKey(studyId);
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(study)) {
      return;
    }

    socket.join(`studio-${study}`);
    socket.emit("studioSnapshot", getStudioSnapshot(study));
  });

  socket.on("disconnect", () => {
    clearTimeout(expiryTimer);
    console.log(`[WS] Client disconnesso (${user.role})`);
  });
});

httpServer.listen(config.port, config.host, () => {
  console.log(`🚀 Server WebSocket attivo su ${config.host}:${config.port}`);
});

// Shutdown controllato: ferma il polling e chiude il pool SQL.
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SERVER] ${signal}: chiusura in corso...`);

  stopRealtime();
  stopDayRollover();
  stopWhatsappScheduler();
  io.close();

  httpServer.close(() => {
    void closePool().finally(() => process.exit(0));
  });

  // Non lasciare il processo appeso a connessioni keep-alive.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
