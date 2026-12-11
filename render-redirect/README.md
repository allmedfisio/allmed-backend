# Redirect Render per i vecchi link `/r/...`

Servizio minimo da pubblicare su **Render** al posto del vecchio backend.
Mantiene lo stesso URL `https://allmed-backend.onrender.com` e reindirizza
solo i link storici `/r/<slug>/<hash>` verso il backend on-prem:

```
https://allmed-backend.onrender.com/r/<slug>/<hash>
  -> 302 https://desk.taild8427a.ts.net:10000/r/<slug>/<hash>
```

Il backend on-prem registra il click in `dbo.whatsapp_messages.clicked_at` e
reindirizza alla landing di recensione. Tutte le altre rotte rispondono 404:
il vecchio frontend in cache smette di scrivere su Firestore.

## Configurazione Render (servizio `allmed-backend`)

Nel dashboard Render, sul servizio esistente:

- **Root Directory**: `render-redirect`
- **Build Command**: `npm install`
- **Start Command**: `npm start`
- **Health Check Path**: `/ping` (o `/ping/health`)
- **Environment**: `TARGET_BASE=https://desk.taild8427a.ts.net:10000`

Poi *Manual Deploy* (o lascia fare all'auto-deploy dopo il push su `main`).

## Verifica

```bash
curl -I https://allmed-backend.onrender.com/r/gilardi-sabrina/79aa0927
# HTTP/1.1 302 Found
# Location: https://desk.taild8427a.ts.net:10000/r/gilardi-sabrina/79aa0927
```

Il servizio Render non usa più Firestore e non ha bisogno di credenziali DB.
