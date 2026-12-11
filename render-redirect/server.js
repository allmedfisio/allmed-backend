const express = require("express");

const app = express();
app.disable("x-powered-by");
const TARGET = (
  process.env.TARGET_BASE || "https://desk.taild8427a.ts.net:10000"
).replace(/\/+$/, "");

app.get("/ping", (_req, res) => {
  res.json({ ok: true, target: TARGET });
});

app.get("/ping/health", (_req, res) => {
  res.json({ status: "ok", target: TARGET });
});

// I vecchi link sono https://allmed-backend.onrender.com/r/<slug>/<hash>.
// Si conserva path e query: il backend on-prem registra il click e
// reindirizza alla landing di recensione.
app.use("/r", (req, res) => {
  res.redirect(302, TARGET + req.originalUrl);
});

app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

const port = Number(process.env.PORT) || 10000;
app.listen(port, () => {
  console.log(`[REDIRECT] :${port} -> ${TARGET}`);
});
