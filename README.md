# AllMed — Backend

API e canale realtime del gestionale della clinica **ALLMEDfisio**.

Il backend è il punto di incontro di tre pezzi:

```
┌──────────────────────┐        HTTP + WebSocket        ┌──────────────────────┐
│  allmed-frontend     │ ─────────────────────────────▶ │  allmed-backend      │
│  Ionic / Angular     │ ◀───────────────────────────── │  Express + Socket.IO │
└──────────────────────┘        eventi in tempo reale  └──────────┬───────────┘
                                                                  │
                                                   Firestore ◀────┤────▶ Firebase Storage
                                                                  │
                                                                  └────▶ OpenWA (invio WhatsApp)
                                                                             ▲
                                                          ┌──────────────────┴────────────┐
                                                          │ allmed-clinic-monitor (PC sede)│
                                                          │ avvia OpenWA e ne mostra lo    │
                                                          │ stato, incluso il QR           │
                                                          └────────────────────────────────┘
```

- **Frontend**: <https://github.com/allmedfisio/allmed-frontend>
- **Produzione**: <https://allmed-backend.onrender.com> — `GET /ping` risponde `pong`
- **Monitor WhatsApp**: repo `allmed-whatsapp-monitor`, gira sul PC della clinica

## Indice

1. [Stack](#stack)
2. [Avvio in locale](#avvio-in-locale)
3. [Variabili d'ambiente](#variabili-dambiente)
4. [Script](#script)
5. [API](#api)
6. [Autenticazione e ruoli](#autenticazione-e-ruoli)
7. [Realtime (Socket.IO)](#realtime-socketio)
8. [Dati su Firestore](#dati-su-firestore)
9. [Deploy su Render](#deploy-su-render)
10. [Diagnostica](#diagnostica)
11. [Note di sicurezza e limiti noti](#note-di-sicurezza-e-limiti-noti)
12. [Struttura del repository](#struttura-del-repository)

## Stack

| Componente | Versione / ruolo |
|---|---|
| Node.js | 20 o superiore |
| TypeScript | 5.8, compilato in `dist/` |
| Express | 5 |
| Socket.IO | 4 |
| firebase-admin | 13 — Firestore e Cloud Storage |
| Autenticazione | `jsonwebtoken` (JWT, 12 ore) + `bcryptjs` |
| Upload | `multer` (in memoria, poi Cloud Storage; max 5 MB, solo immagini) |
| Sicurezza HTTP | `helmet`, CORS con allowlist, `express-rate-limit` |
| Validazione | `zod` (schemi strict) + `sanitize-html` (promo ticket) |
| CORS | allowlist di origini (`CORS_ORIGINS`, default: hosting ufficiale + localhost) |
| Limite body | JSON 1 MB, form 100 KB |

## Avvio in locale

Serve un progetto Firebase con Firestore e una chiave di servizio.

```bash
npm ci

# credenziali: metti il file della service account nella root del progetto
# (scaricabile da Firebase Console → Impostazioni progetto → Account di servizio)
#   firebase-key.json

# variabili d'ambiente: crea .env partendo dalla tabella qui sotto
# come minimo JWT_SECRET_KEY

npm run build
npm start          # node dist/index.js
```

Il server ascolta sulla porta `PORT` (default **5000**). Verifica:

```bash
curl http://localhost:5000/ping          # pong
curl http://localhost:5000/ping/health   # stato Firestore + uptime
```

Per lo sviluppo con ricarica automatica:

```bash
npx ts-node-dev --respawn --transpile-only src/index.ts
```

> Lo script `npm run dev` richiama `ts-node-dev`, che **non è tra le dipendenze** del
> progetto: su un clone pulito fallisce. Usa `npx` come sopra, oppure `npm run build && npm start`.

### Come vengono caricate le credenziali Firebase

`src/firebase.ts` cerca la service account in questo ordine e si ferma al primo che trova:

1. `/etc/secrets/firebase-key.json` — il Secret File montato da Render in produzione;
2. `firebase-key.json` nella root del progetto — uso locale;
3. la variabile d'ambiente `SERVICE_ACCOUNT_JSON` con il JSON completo.

Se non trova nulla, il processo termina con un messaggio esplicito.

## Variabili d'ambiente

Nessun valore è versionato: `.env`, `firebase-key.json` e `src/firebase-key.json` sono in `.gitignore`.

| Nome | Obbligatoria | A cosa serve |
|---|---|---|
| `PORT` | no | Porta HTTP. Default `5000`; Render la imposta da sé. |
| `JWT_SECRET_KEY` | **sì** | Segreto con cui vengono firmati i token di login. Minimo 32 caratteri; se manca o è più corto il processo termina all'avvio. Se cambia, tutti gli utenti devono rifare l'accesso. |
| `JWT_EXPIRES_IN` | no | Durata dei token (default `12h`). |
| `CORS_ORIGINS` | no | Elenco separato da virgole delle origini autorizzate (es. `https://allmed-manager-frontend.web.app`). Se assente usa l'allowlist predefinita con hosting ufficiale e localhost. |
| `TRUST_PROXY` | no | Default attivo (`trust proxy = 1`), richiesto da Render per IP reali e rate limit. Impostare `false` solo se il backend è esposto direttamente senza proxy. |
| `REALTIME_DISABLED` | no | `1` disattiva i listener Firestore e lascia le stanze vuote: serve solo ai test locali senza dati reali. |
| `FIREBASE_STORAGE_BUCKET` | sì per gli upload | Bucket usato per le immagini promozionali dei ticket. |
| `SERVICE_ACCOUNT_JSON` | alternativa al file | Service account in JSON su una sola riga. |
| `BACKEND_PUBLIC_URL` | sì per il tracking | URL pubblico del backend (in produzione `https://allmed-backend.onrender.com`). Serve a costruire i link `/r/...` inseriti nei messaggi WhatsApp. Se manca, i link puntano a `localhost`. |
| `OPENWA_API_URL` | sì per WhatsApp | Base URL delle API OpenWA, con `/api` finale (default `http://localhost:2785/api`). |
| `OPENWA_API_KEY` | sì per WhatsApp | Header `X-API-Key` verso OpenWA. |
| `OPENWA_SESSION_ID` | sì per WhatsApp | ID della sessione WhatsApp da usare per l'invio. |
| `FIREBASE_CONFIG` | **no, anzi** | Ereditata da ambienti Firebase CLI. Se presente su Render, Firebase Admin può risultare già inizializzato con credenziali sbagliate e il login fallisce: **va rimossa**. |
| `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | no | Residui di configurazioni precedenti, non letti dal codice attuale. |

Senza `OPENWA_API_KEY` o `OPENWA_SESSION_ID` il resto del gestionale funziona: solo l'invio WhatsApp risponde `503` con l'anteprima del messaggio.

## Script

| Comando | Cosa fa |
|---|---|
| `npm run build` | Compila `src/` in `dist/` con `tsc`. **Va eseguito prima di ogni push che modifica `src/`.** |
| `npm start` | Avvia `node dist/index.js`. |
| `npm run dev` | Avvio con ricarica automatica (richiede `ts-node-dev`, vedi sopra). |

> **`dist/` è versionato di proposito.** Il deploy su Render si appoggia ai file compilati
> presenti nel repository. Se modifichi `src/` e non ricompili, in produzione resta il
> codice vecchio. Non aggiungere `dist/` al `.gitignore`.

## API

Tutte le rotte sono relative all'URL del backend. Salvo diversa indicazione richiedono
l'header `Authorization: Bearer <token>`; tra parentesi i ruoli ammessi.

### Autenticazione

| Metodo | Percorso | Auth | Descrizione |
|---|---|---|---|
| `POST` | `/auth/login` | pubblica | Body `{ username, password }` → `{ token }` valido 12 ore. Qualsiasi credenziale errata risponde `401 { error: "Credenziali non valide" }` (nessuna distinzione tra utente assente e password sbagliata). Limitato a 10 tentativi ogni 15 minuti per IP. |
| `GET` | `/auth/me` | qualsiasi ruolo | Profilo dell'utente del token → `{ name, avatarUrl }`. |

### Pazienti

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/patients` | admin, segreteria | Crea un paziente. Body: `full_name`, `assigned_doctor` (id **o** nome), `appointment_time`, `status`, `phone` (opzionale). Assegna `assigned_number` progressivo. |
| `POST` | `/patients/bulk` | admin, segreteria | Import massivo: body `{ data: [...] }`, massimo **500** righe. Salta i duplicati (stesso nome + stesso orario). Risponde `{ created, processed }`. |
| `GET` | `/patients/waiting` | admin, segreteria | Tutti i pazienti ordinati per `assigned_number`. |
| `PUT` | `/patients/:id/call` | admin, segreteria, medico | Chiama il paziente: porta a `in_visita` e completa automaticamente l'eventuale paziente già in visita dello stesso medico. |
| `PUT` | `/patients/:id/arrive` | admin, segreteria | Segnala l'arrivo: da `prenotato` a `in_attesa`, risolvendo e salvando `assigned_doctor_id`. `400` se il medico non è attivo. |
| `GET` | `/patients/doctor/:doctorId` | admin, segreteria, medico | `{ current, next }`: paziente in visita e prossimo in attesa (per `appointment_time`). |
| `GET` | `/patients/study/:studyId` | admin, segreteria, medico | **Deprecata**, risponde `410`. Usa `/patients/doctor/:doctorId`. |
| `PUT` | `/patients/:id` | admin, segreteria | Aggiornamento parziale con whitelist: `full_name`, `assigned_doctor_name`, `appointment_time`, `phone`. Campi extra o sconosciuti vengono rifiutati con `400`. |
| `PUT` | `/patients/:id/archive` | admin, segreteria | Archivia: `status: "in_archivio"`, `last_visit_date` odierna, `assigned_doctor_name` consolidato. |
| `DELETE` | `/patients/:id` | admin, segreteria | Elimina il paziente. La rimozione viene propagata dal listener realtime con `patientRemoved`. |

> La vecchia `DELETE /patients` (svuotamento completo della collezione) è stata rimossa:
> risponde `404`.

### Medici

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/doctors` | admin, segreteria | Body `{ name, study }`, entrambi obbligatori. |
| `GET` | `/doctors/active-doctors` | tutti | Medici presenti nella collezione `doctors`. |
| `PUT` | `/doctors/:id/call` | admin, segreteria, medico | Salva `last_patient` sul medico. Il body accetta solo `{ last_patient }`; campi extra vengono rifiutati. |
| `DELETE` | `/doctors/:id` | admin, segreteria | Elimina il medico e porta a `completato` i suoi pazienti `in_visita`. |
| `GET` | `/doctors/all-doctors` | admin, segreteria | Unione tra `doctor-list` e `doctors`, ordinata per cognome. I nomi presenti solo in `doctor-list` compaiono con `id: "temp-<nome>"` e `study: "N/A"`. |
| `GET` | `/doctors/doctor-list` | admin, segreteria | Elenco dei soli nomi disponibili, in ordine alfabetico. |
| `POST` | `/doctors/doctor-list` | admin, segreteria | Aggiunge un nome all'elenco. `400` se già presente. |

### Ticket

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `GET` | `/ticket` | admin, segreteria | Template corrente (`ticketTemplates/default`). |
| `PUT` | `/ticket` | admin, segreteria | Aggiorna il template in merge. `headerText`/`footerText` sono ridotti a testo semplice, `promoHtml` è sanitizzato con whitelist, `headerImageUrl` deve essere HTTPS e `primaryColor` un colore hex. |
| `POST` | `/ticket/promo-image` | admin, segreteria | `multipart/form-data`, campo `image`. Solo JPG/PNG/WEBP/GIF fino a **5 MB**, nome file UUID. Carica su Cloud Storage in `ticket-promos/` e risponde `{ url }` pubblico. |

### WhatsApp e marketing

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/whatsapp/send` | admin, segreteria | Body `{ phoneNumber, patientName, landingLink?, patientId? }`, validato con zod. Normalizza il numero (prefisso `39`, solo cifre), accetta solo link HTTPS verso `allmedfisio.it`, genera un `short_hash` casuale a **64 bit**, invia via OpenWA e registra il messaggio. `503` se OpenWA non è configurato, `502` se OpenWA risponde male. Limite: 60 invii/ora per IP. |
| `GET` | `/whatsapp/status` | admin, segreteria | `{ connected, session }` oppure `{ connected: false, ... }`. |
| `GET` | `/r/:patientSlug/:shortHash` | **pubblica** | Link di tracking inserito nel messaggio. Registra il primo clic (`clicked_at`), **senza IP e user agent**, e reindirizza `302` alla landing ufficiale. Hash malformato o assente → home del sito. |
| `GET` | `/marketing/stats?days=30` | admin, segreteria | `{ total_sent, total_clicked, click_rate, by_day[], recent[20] }` sui messaggi WhatsApp. `days` è limitato a 1–365 e le righe lette a 5000. |

### Diagnostica

| Metodo | Percorso | Auth | Descrizione |
|---|---|---|---|
| `GET` | `/ping` | pubblica | `pong` in testo. Usata come health check di Render. |
| `GET` | `/ping/health` | pubblica | `{ status, firestore: { reachable, responseMs }, uptime }`. In caso di errore risponde `503` senza dettagli interni e avvia il recovery se l'errore è `PERMISSION_DENIED`. |

## Autenticazione e ruoli

- Il login restituisce un JWT firmato con `JWT_SECRET_KEY`, valido **12 ore**, con payload
  `{ id, username, role, iat, exp }`. Non esiste refresh token né revoca: per disconnettere
  tutti basta cambiare il segreto.
- Il token va inviato come `Authorization: Bearer <token>`.
- Due middleware in `src/routes/auth.ts`: `authenticateToken` (verifica firma e scadenza,
  altrimenti `401`) e `authorizeRoles(...)` (controlla `req.user.role`, altrimenti `403`).
- La scadenza è applicata anche ai socket: alla scadenza del JWT la connessione viene chiusa.
- I ruoli sono un campo del documento in `admins` e sono quattro:

| Ruolo | Cosa può fare |
|---|---|
| `admin` | tutto |
| `segreteria` | pazienti, medici, ticket, WhatsApp, statistiche marketing |
| `medico` | vedere i medici attivi, chiamare il paziente, leggere i propri pazienti |
| `sala-attesa` | sola lettura dei medici attivi (schermo in sala d'attesa) |

## Realtime (Socket.IO)

Il server espone Socket.IO sullo stesso host e sulla stessa porta dell'API.

**Handshake autenticato**

Ogni connessione deve presentare un JWT valido, in uno dei due modi:

```js
io("https://allmed-backend.onrender.com", {
  transports: ["websocket"],
  auth: { token },              // preferito
});
// oppure header: Authorization: Bearer <token>
```

Senza token, con token scaduto o non valido il server rifiuta la connessione con
`connect_error: "unauthorized"`. Il token viene verificato anche alla scadenza: il socket
viene chiuso e il client deve rifare il login.

**Stanze e ruoli**

| Evento client | Stanza | Ruoli ammessi | Dati ricevuti |
|---|---|---|---|
| `joinSegreteria` | `segreteria` | `admin`, `segreteria` | Elenco pazienti completo (`patientsSnapshot`) e delta |
| `joinSala` | `sala-attesa` | `admin`, `segreteria`, `sala-attesa`, `medico` | Solo numero, medico, stato e orario: **nessun nome o telefono** |
| `joinStudio`, argomento `studyId` | `studio-<studyId>` | `admin`, `segreteria`, `medico` | Solo i pazienti attivi dei medici di quello studio |

I join sono espliciti e controllati lato server: un ruolo non ammesso non entra nella stanza
e non riceve alcun payload. `studyId` è accettato solo se composto da 1–20 caratteri
alfanumerici, `_` o `-`.

**Eventi emessi dal server**

| Evento | Destinatari | Payload |
|---|---|---|
| `doctorsSnapshot` | Ogni socket autenticato, alla connessione e a ogni modifica di `doctors` | `[{ id, name, study }]`; `last_patient` è incluso solo per `admin` e `segreteria` |
| `patientsSnapshot` | Stanza `segreteria`, al join e alla prima lettura Firestore | Array completo dei pazienti |
| `patientChanged` | Stanza `segreteria` | `{ id, ...campi del documento }` |
| `patientRemoved` | Stanza `segreteria` | `{ id }` |
| `salaSnapshot` | Stanza `sala-attesa`, al join e a ogni modifica | `[{ id, assigned_number, assigned_doctor_id, status, appointment_time }]` |
| `studioSnapshot` | Stanza `studio-<id>`, al join e a ogni modifica | `[{ id, full_name, assigned_number, assigned_doctor_id, status, appointment_time }]` |

Esempio minimo lato client:

```js
import { io } from "socket.io-client";

const socket = io("https://allmed-backend.onrender.com", {
  transports: ["websocket"],
  auth: { token },
});

socket.on("connect", () => socket.emit("joinSegreteria"));
socket.on("patientsSnapshot", (patients) => console.log(patients));
socket.on("patientChanged", (patch) => console.log(patch));
```

> Il listener Firestore che alimenta gli eventi è unico (`src/realtime.ts`) e viene creato
> all'avvio. Filtra i pazienti con stato `prenotato`, `in_attesa`, `in_visita`, `completato`,
> `in_archivio`, ordinati per `assigned_number`. Le route REST non emettono più dati dei
> pazienti: tutto passa da qui, con payload diversi per ruolo. Se Firestore non è raggiungibile
> all'avvio, gli elenchi restano vuoti finché il processo non viene riavviato.

## Dati su Firestore

| Collezione | Campi principali |
|---|---|
| `admins` | `username`, `password` (hash bcrypt), `role`, `avatarUrl` |
| `doctors` | `name`, `study`, campi aggiornati da `PUT /doctors/:id/call` |
| `doctor-list` | `name` — elenco dei medici prenotabili, anche non ancora attivi |
| `patients` | `full_name`, `assigned_number`, `appointment_time`, `status`, `assigned_doctor_name`, `assigned_doctor_id`, `phone`, `last_visit_date` |
| `ticketTemplates/default` | template del ticket stampato |
| `whatsapp_messages` | `patient_id`, `patient_name`, `phone`, `chat_id`, `short_hash`, `patient_slug`, `sent_at`, `message_id`, `clicked_at`, `landing_link` |

**Ciclo di vita del paziente**

```
prenotato ──arrive──▶ in_attesa ──call──▶ in_visita ──(chiamata del successivo
                                                      o medico rimosso)──▶ completato
                                                                              │
                                                                          archive
                                                                              ▼
                                                                         in_archivio
```

`assigned_number` è progressivo: viene calcolato come massimo esistente + 1 al momento
dell'inserimento.

## Deploy su Render

- Il servizio è collegato al branch `main`: **ogni push su `main` fa ripartire il deploy**.
- Comando di avvio: `node dist/index.js` (`npm start`).
- Credenziali: su Render va creato un **Secret File** chiamato `firebase-key.json`, montato
  in `/etc/secrets/`. In alternativa si può usare la variabile `SERVICE_ACCOUNT_JSON`.
- Variabili da impostare: `JWT_SECRET_KEY`, `BACKEND_PUBLIC_URL`, `OPENWA_API_URL`,
  `OPENWA_API_KEY`, `OPENWA_SESSION_ID`, `FIREBASE_STORAGE_BUCKET`.
  Consigliate: `CORS_ORIGINS` (se l'hosting cambia) e `TRUST_PROXY=false` solo se non c'è proxy.
- **Rimuovi `FIREBASE_CONFIG`** se presente: è la causa più frequente di login rotto dopo
  un riavvio.

**Regole Firestore e Storage**

Il frontend non usa l'SDK Firebase: ogni accesso passa dal backend con Admin SDK. Le regole
in `firestore.rules` e `storage.rules` negano qualsiasi accesso diretto dai client. Vanno
pubblicate dal progetto `allmedfisio-backend`:

```bash
firebase deploy --only firestore:rules,storage --project allmedfisio-backend
```

**Procedura di rilascio**

```bash
npm run build                 # ricompila dist/
git add -A
git commit -m "feat: ..."
git push origin main          # parte il deploy automatico
```

Verifica dopo il deploy (attendi la fine del build nella dashboard Render):

```bash
curl https://allmed-backend.onrender.com/ping         # pong
curl https://allmed-backend.onrender.com/ping/health  # status ok
```

**Rollback**: dalla dashboard Render, *Deploys* → seleziona il deploy precedente →
*Redeploy*. In alternativa `git revert <commit>` e push.

> Il piano gratuito di Render mette il servizio in pausa dopo un periodo di inattività:
> la prima richiesta dopo la pausa può richiedere 30-60 secondi. Non è un guasto.

## Diagnostica

| Sintomo | Causa probabile | Rimedio |
|---|---|---|
| Il login risponde `500` con `PERMISSION_DENIED` | Token OAuth2 di Firestore scaduto | Il codice tenta da solo `recoverFirestoreAuth()`; se persiste, riavvia il servizio da Render. |
| Il login risponde `500` dopo un riavvio | `FIREBASE_CONFIG` presente su Render | Rimuovi la variabile e ridispiega. |
| Il processo non parte: `[CONFIG] JWT_SECRET_KEY ...` | Variabile mancante o più corta di 32 caratteri | Imposta un segreto adeguato (`openssl rand -hex 64`). |
| `401 Credenziali non valide` con credenziali giuste | Utente assente in `admins`, password errata o progetto Firebase sbagliato | Controlla `project_id` nella chiave di servizio e il contenuto di `admins`. Il messaggio è volutamente generico. |
| `401 Sessione non valida o scaduta` | Header mancante o token scaduto (12 ore) | Rifai il login. |
| `403 Permesso negato` | Ruolo dell'utente non ammesso | Controlla il campo `role` in `admins`. |
| `429 Troppi tentativi` | Rate limit login (10/15 min) o API (600/min) | Attendi la finestra; verifica che `TRUST_PROXY` sia corretto su Render. |
| Il browser blocca le chiamate con errore CORS | Origine non inclusa in `CORS_ORIGINS` | Aggiungi l'origine esatta (schema + host, senza slash finale) e ridispiega. |
| Socket rifiutato con `unauthorized` | Token assente, scaduto o firmato con un altro segreto | Rifai il login; se hai cambiato `JWT_SECRET_KEY`, tutti i token sono invalidati. |
| L'invio WhatsApp risponde `503` | `OPENWA_API_KEY` o `OPENWA_SESSION_ID` mancanti | Configura le variabili; verifica lo stato con `GET /whatsapp/status`. |
| L'invio WhatsApp risponde `502` | OpenWA irraggiungibile o sessione disaccoppiata | Apri il monitor sul PC della clinica: se la card dice "QR da scansionare", usa **Mostra QR**. |
| I link nei messaggi puntano a `localhost` | `BACKEND_PUBLIC_URL` non impostata | Impostala su Render e ridispiega. |
| I link di tracking portano sempre alla home del sito | `short_hash` non trovato in `whatsapp_messages` | Controlla che il documento sia stato salvato: l'errore di Firestore sull'invio viene loggato ma non blocca il messaggio. |
| Il frontend non vede gli aggiornamenti in tempo reale | Socket non connesso o listener Firestore caduto | Controlla i log Render per `[WS] Client connesso` e `[onSnapshot] Errore listener`. |

## Note di sicurezza e limiti noti

**Misure attive**

- **CORS con allowlist**: solo le origini configurate ricevono gli header CORS; il default
  copre hosting ufficiale e sviluppo locale. Non è una difesa per client non-browser: la
  protezione reale resta il JWT.
- **Socket autenticato**: handshake JWT, stanze per ruolo, payload minimi, chiusura alla
  scadenza del token.
- **Helmet** con `x-powered-by` disattivato, limiti body, 404/error handler JSON senza stack
  trace, rate limit su login, API e invio WhatsApp.
- **Validazione e whitelist** con zod su pazienti, medici, ticket e WhatsApp; `PUT /patients/:id`
  non accetta più campi arbitrari.
- **XSS ticket**: la promo è sanitizzata due volte (backend con whitelist, frontend con
  DOMPurify) e la stampa usa DOM/`textContent`, non `document.write`.
- **Upload**: solo immagini, max 5 MB, nome file UUID.
- **Segreti**: nessun default hardcoded nel codice; `JWT_SECRET_KEY` è obbligatoria e validata
  all'avvio. Le credenziali Firebase non vengono loggate.
- **Regole Firebase deny-all** per Firestore e Storage.
- **Data minimization**: il tracking WhatsApp non salva più IP e user agent.

**Limiti residui**

- **JWT in `localStorage`**: resta esposto a XSS; la CSP dell'hosting riduce la superficie ma
  non sostituisce un refresh token in cookie `HttpOnly` (fuori scope Blocco A).
- **Nessuna revoca token**: per invalidare tutti i token bisogna cambiare `JWT_SECRET_KEY`.
- **`dist/` versionato**: necessario al deploy, ma significa che il codice eseguibile è nel
  repository. Non committare mai `dist/` senza il corrispondente `src/`.
- **`/uploads` è una rotta statica legacy**: le immagini promozionali oggi vanno su Cloud
  Storage. I file in `src/uploads/` sono storici; una promo che punta ancora a un URL locale
  non viene più stampata (servono URL HTTPS).
- **Nessun test automatico**: `npm test` è il placeholder di npm. Gli smoke test del Blocco A
  sono stati eseguiti manualmente con `REALTIME_DISABLED=1`.
- **Dipendenze**: `npm audit` segnala vulnerabilità note (soprattutto transitive); la
  revisione è rimandata al Blocco C insieme agli aggiornamenti Angular/Electron.

## Struttura del repository

```
src/
  index.ts              avvio Express, Helmet/CORS/rate limit, Socket.IO autenticato
  config.ts             validazione env (JWT, CORS, trust proxy, realtime)
  realtime.ts           listener Firestore unico e payload per ruolo
  firebase.ts           init Firebase Admin, caricamento credenziali, auto-recovery
  middleware/
    rateLimit.ts        limiter login, API e WhatsApp
  lib/
    sanitize.ts         sanitizzazione HTML/testo del ticket
    urls.ts             allowlist landing e immagini HTTPS
  routes/
    auth.ts             login, me, middleware token e ruoli
    patients.ts         pazienti, chiamata, arrivo, archiviazione, import massivo
    doctors.ts          medici attivi e elenco nomi disponibili
    ticket.ts           template ticket e upload immagine promozionale
    whatsapp.ts         invio messaggi e stato OpenWA
    marketing.ts        redirect di tracking e statistiche
    ping.ts             health check
dist/                   output di `tsc`, versionato (usato dal deploy)
firestore.rules         deny-all accesso diretto Firestore
storage.rules           deny-all accesso diretto Storage
firebase.json           configurazione regole Firebase CLI
tsconfig.json
```
