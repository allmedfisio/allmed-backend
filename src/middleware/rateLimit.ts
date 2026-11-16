import { rateLimit } from "express-rate-limit";

/** Login: max 10 tentativi falliti ogni 15 minuti per IP. */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: "Troppi tentativi di accesso. Riprova tra qualche minuto." },
});

/** Invio WhatsApp: max 60 messaggi ogni ora per IP. */
export const whatsappSendLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Troppi invii WhatsApp. Riprova più tardi." },
});

/** Limite generale anti-abuso. */
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Troppe richieste. Riprova tra poco." },
});
