import express from "express";
import { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { db, isPermissionDenied, recoverFirestoreAuth } from "../firebase";
import { config } from "../config";

const router = express.Router();

// Hash di comodo usato quando l'utente non esiste: mantiene il tempo di
// risposta simile a quello di una password sbagliata.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("allmed-dummy-password", 10);

const loginSchema = z
  .object({
    username: z.string().trim().min(1).max(100),
    password: z.string().min(1).max(200),
  })
  .strict();

export interface JwtUser {
  id: string;
  username: string;
  role: string;
  /** Scadenza del token (secondi Unix), usata per chiudere i socket alla scadenza. */
  exp: number;
}

// Helper: esegue una promise con timeout (protegge da query Firestore bloccate)
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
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
async function queryAdminsByUsername(username: string) {
  try {
    return await withTimeout(
      db.collection("admins").where("username", "==", username).get(),
      15000,
      "Firestore query admins",
    );
  } catch (err: any) {
    if (isPermissionDenied(err)) {
      console.warn("⚠️ Firestore auth scaduta, tentativo recovery...");
      const recovered = await recoverFirestoreAuth();
      if (recovered) {
        console.log("🔄 Recovery riuscito, riprovo la query...");
        return await withTimeout(
          db.collection("admins").where("username", "==", username).get(),
          15000,
          "Firestore query admins (retry dopo recovery)",
        );
      }
      console.error("❌ Recovery fallito");
    }
    throw err;
  }
}

/** Verifica un JWT e restituisce il payload applicativo, oppure null. */
export function verifyToken(token: string): JwtUser | null {
  try {
    const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    if (
      typeof payload.id !== "string" ||
      typeof payload.username !== "string" ||
      typeof payload.role !== "string" ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }
    return {
      id: payload.id,
      username: payload.username,
      role: payload.role,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}

// Endpoint di login
router.post("/login", async (req: any, res: any) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(401).json({ error: "Credenziali non valide" });
  }

  const { username, password } = parsed.data;

  try {
    const snapshot = await queryAdminsByUsername(username);
    const userDoc = snapshot.empty ? null : snapshot.docs[0];
    const user = userDoc?.data() ?? null;

    const passwordHash =
      typeof user?.password === "string"
        ? user.password
        : DUMMY_PASSWORD_HASH;
    const validPassword = await bcrypt.compare(password, passwordHash);

    if (
      !userDoc ||
      !user ||
      !validPassword ||
      typeof user.role !== "string" ||
      typeof user.username !== "string"
    ) {
      return res.status(401).json({ error: "Credenziali non valide" });
    }

    const token = jwt.sign(
      {
        id: userDoc.id,
        username: user.username,
        role: user.role,
      },
      config.jwtSecret,
      { expiresIn: config.jwtExpiresIn as any },
    );

    return res.json({ token });
  } catch (err: any) {
    // Nessun dettaglio interno nella risposta al client.
    console.error("[AUTH] Errore login:", err?.code || err?.message || err);
    return res.status(500).json({ error: "Errore nel server" });
  }
});

// Middleware per proteggere le rotte
export const authenticateToken = (req: any, res: any, next: any) => {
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

// Middleware di autorizzazione
export function authorizeRoles(...allowed: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const role = (req as any).user?.role;
    if (!allowed.includes(role)) {
      res.status(403).json({ error: "Permesso negato" });
      return;
    }
    next();
  };
}

// Restituisce il profilo dell'utente loggato
router.get(
  "/me",
  authenticateToken,
  async (req: any, res: any): Promise<void> => {
    try {
      const adminId = req.user.id;
      const userDoc = await db.collection("admins").doc(adminId).get();
      if (!userDoc.exists) {
        res.status(404).json({ error: "Utente non trovato" });
        return;
      }
      const { username, avatarUrl } = userDoc.data()!;
      res.json({ name: username, avatarUrl });
    } catch (err) {
      console.error("[AUTH] Errore in GET /auth/me");
      res.status(500).json({ error: "Errore del server" });
    }
  },
);

export default router;
