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
exports.setupPingRoutes = setupPingRoutes;
const express_1 = __importDefault(require("express"));
const db_1 = require("../db");
const router = express_1.default.Router();
function setupPingRoutes() {
    // Ping base
    router.get("/", (_req, res) => __awaiter(this, void 0, void 0, function* () {
        res.status(200).send("pong");
    }));
    // Health check: verifica che AllMedDB risponda.
    router.get("/health", (_req, res) => __awaiter(this, void 0, void 0, function* () {
        try {
            const startedAt = Date.now();
            yield (0, db_1.queryOne)(`SELECT TOP (1) id FROM dbo.admins`);
            const responseMs = Date.now() - startedAt;
            res.json({
                status: "ok",
                database: {
                    reachable: true,
                    responseMs,
                },
                uptime: process.uptime(),
            });
        }
        catch (err) {
            console.error("[HEALTH] Errore database:", (err === null || err === void 0 ? void 0 : err.message) || err);
            // Nessun dettaglio interno (codici, messaggi, conteggi) verso l'esterno.
            res.status(503).json({
                status: "error",
                database: {
                    reachable: false,
                },
            });
        }
    }));
    return router;
}
