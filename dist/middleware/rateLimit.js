"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.apiLimiter = exports.whatsappSendLimiter = exports.loginLimiter = void 0;
const express_rate_limit_1 = require("express-rate-limit");
/** Login: max 10 tentativi falliti ogni 15 minuti per IP. */
exports.loginLimiter = (0, express_rate_limit_1.rateLimit)({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: { error: "Troppi tentativi di accesso. Riprova tra qualche minuto." },
});
/** Invio WhatsApp: max 60 messaggi ogni ora per IP. */
exports.whatsappSendLimiter = (0, express_rate_limit_1.rateLimit)({
    windowMs: 60 * 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Troppi invii WhatsApp. Riprova più tardi." },
});
/** Limite generale anti-abuso. */
exports.apiLimiter = (0, express_rate_limit_1.rateLimit)({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Troppe richieste. Riprova tra poco." },
});
