import express from "express";
import { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { queryOne } from "../db";
import { isUuid } from "../lib/dates";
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

interface AdminRow {
  id: string;
  username: string;
  password_hash: string;
  role: string;
  avatar_url: string | null;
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
    const user = await queryOne<AdminRow>(
      `SELECT id, username, password_hash, role, avatar_url
         FROM dbo.admins
        WHERE username = @username`,
      { username },
    );

    const passwordHash =
      typeof user?.password_hash === "string"
        ? user.password_hash
        : DUMMY_PASSWORD_HASH;
    const validPassword = await bcrypt.compare(password, passwordHash);

    if (
      !user ||
      !validPassword ||
      typeof user.role !== "string" ||
      typeof user.username !== "string"
    ) {
      return res.status(401).json({ error: "Credenziali non valide" });
    }

    const token = jwt.sign(
      {
        id: user.id,
        username: user.username,
        role: user.role,
      },
      config.jwtSecret,
      { expiresIn: config.jwtExpiresIn as any },
    );

    return res.json({ token });
  } catch (err: any) {
    // Nessun dettaglio interno nella risposta al client.
    console.error("[AUTH] Errore login:", err?.message || err);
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
      const adminId = req.user.id as string;
      if (!isUuid(adminId)) {
        res.status(404).json({ error: "Utente non trovato" });
        return;
      }

      const user = await queryOne<{
        username: string;
        avatar_url: string | null;
      }>(
        `SELECT username, avatar_url
           FROM dbo.admins
          WHERE id = @id`,
        { id: adminId },
      );

      if (!user) {
        res.status(404).json({ error: "Utente non trovato" });
        return;
      }

      res.json({
        name: user.username,
        ...(user.avatar_url ? { avatarUrl: user.avatar_url } : {}),
      });
    } catch (err: any) {
      console.error("[AUTH] Errore in GET /auth/me:", err?.message || err);
      res.status(500).json({ error: "Errore del server" });
    }
  },
);

export default router;
