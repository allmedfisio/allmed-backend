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
| Upload | `multer` (in memoria, poi Cloud Storage) |
| CORS | aperto (`origin: true`) |
| Limite body | 20 MB per JSON e form |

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
| `JWT_SECRET_KEY` | **sì** | Segreto con cui vengono firmati i token di login. Se cambia, tutti gli utenti devono rifare l'accesso. |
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
| `POST` | `/auth/login` | pubblica | Body `{ username, password }` → `{ token }` valido 12 ore. Errori: `401 { error: "Nessun utente" }`, `401 { error: "Password sbagliata" }`. |
| `POST` | `/auth/register` | pubblica | Body `{ username, password, avatarUrl }` → `201`. **Non usata dal frontend**; crea un utente senza campo `role` (vedi note di sicurezza). |
| `GET` | `/auth/me` | qualsiasi ruolo | Profilo dell'utente del token → `{ name, avatarUrl }`. |

### Pazienti

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/patients` | admin, segreteria | Crea un paziente. Body: `full_name`, `assigned_doctor` (id **o** nome), `appointment_time`, `status`, `phone` (opzionale). Assegna `assigned_number` progressivo. |
| `POST` | `/patients/bulk` | admin, segreteria | Import massivo: body `{ data: [...] }`. Salta righe senza `full_name`/`appointment_time` e i duplicati (stesso nome + stesso orario). Risponde `{ created, processed }`. |
| `GET` | `/patients/waiting` | admin, segreteria | Tutti i pazienti ordinati per `assigned_number`. |
| `PUT` | `/patients/:id/call` | admin, segreteria, medico | Chiama il paziente: porta a `in_visita` e completa automaticamente l'eventuale paziente già in visita dello stesso medico. |
| `PUT` | `/patients/:id/arrive` | admin, segreteria | Segnala l'arrivo: da `prenotato` a `in_attesa`, risolvendo e salvando `assigned_doctor_id`. `400` se il medico non è attivo. |
| `GET` | `/patients/doctor/:doctorId` | admin, segreteria, medico | `{ current, next }`: paziente in visita e prossimo in attesa (per `appointment_time`). |
| `GET` | `/patients/study/:studyId` | admin, segreteria, medico | **Deprecata**, risponde `410`. Usa `/patients/doctor/:doctorId`. |
| `PUT` | `/patients/:id` | admin, segreteria | Aggiornamento parziale: il body viene scritto così com'è sul documento. |
| `PUT` | `/patients/:id/archive` | admin, segreteria | Archivia: `status: "in_archivio"`, `last_visit_date` odierna, `assigned_doctor_name` consolidato. |
| `DELETE` | `/patients/:id` | admin, segreteria | Elimina il paziente ed emette `patientRemoved`. |
| `DELETE` | `/patients` | admin, segreteria | Svuota la collezione (batch). Risponde `204`. **Operazione irreversibile**: non è usata dall'interfaccia. |

### Medici

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/doctors` | admin, segreteria | Body `{ name, study }`, entrambi obbligatori. |
| `GET` | `/doctors/active-doctors` | tutti | Medici presenti nella collezione `doctors`. |
| `PUT` | `/doctors/:id/call` | admin, segreteria, medico | Salva sul medico il paziente appena chiamato (body con i campi da aggiornare). |
| `DELETE` | `/doctors/:id` | admin, segreteria | Elimina il medico e porta a `completato` i suoi pazienti `in_visita`. |
| `GET` | `/doctors/all-doctors` | admin, segreteria | Unione tra `doctor-list` e `doctors`, ordinata per cognome. I nomi presenti solo in `doctor-list` compaiono con `id: "temp-<nome>"` e `study: "N/A"`. |
| `GET` | `/doctors/doctor-list` | admin, segreteria | Elenco dei soli nomi disponibili, in ordine alfabetico. |
| `POST` | `/doctors/doctor-list` | admin, segreteria | Aggiunge un nome all'elenco. `400` se già presente. |

### Ticket

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `GET` | `/ticket` | admin, segreteria | Template corrente (`ticketTemplates/default`). |
| `PUT` | `/ticket` | admin, segreteria | Aggiorna il template in merge e notifica i client con `ticketTemplateUpdated`. |
| `POST` | `/ticket/promo-image` | admin, segreteria | `multipart/form-data`, campo `image`. Carica su Cloud Storage in `ticket-promos/` e risponde `{ url }` pubblico. |

### WhatsApp e marketing

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/whatsapp/send` | admin, segreteria | Body `{ phoneNumber, patientName, landingLink?, patientId? }`. Normalizza il numero (prefisso `39`, solo cifre), costruisce il link `/r/<nome-paziente>/<hash>`, invia via OpenWA e registra il messaggio. `503` se OpenWA non è configurato, `502` se OpenWA risponde male. |
| `GET` | `/whatsapp/status` | admin, segreteria | `{ connected, session }` oppure `{ connected: false, reason }`. |
| `GET` | `/r/:patientSlug/:shortHash` | **pubblica** | Link di tracking inserito nel messaggio. Registra il primo clic (`clicked_at`, IP, user agent) e reindirizza `302` alla landing page. Se l'hash non esiste, reindirizza alla home del sito. |
| `GET` | `/marketing/stats?days=30` | admin, segreteria | `{ total_sent, total_clicked, click_rate, by_day[], recent[20] }` sui messaggi WhatsApp. |

### Diagnostica

| Metodo | Percorso | Auth | Descrizione |
|---|---|---|---|
| `GET` | `/ping` | pubblica | `pong` in testo. Usata come health check di Render. |
| `GET` | `/ping/health` | pubblica | `{ status, firestore: { reachable, responseMs, adminsCount }, uptime }`. Risponde `503` se Firestore non risponde e avvia il recovery se l'errore è `PERMISSION_DENIED`. |

## Autenticazione e ruoli

- Il login restituisce un JWT firmato con `JWT_SECRET_KEY`, valido **12 ore**, con payload
  `{ id, username, role }`. Non esiste refresh token né revoca: per disconnettere tutti
  basta cambiare il segreto.
- Il token va inviato come `Authorization: Bearer <token>`.
- Due middleware in `src/routes/auth.ts`: `authenticateToken` (verifica la firma, altrimenti
  `403`) e `authorizeRoles(...)` (controlla `req.user.role`, altrimenti `403`).
- I ruoli sono un campo del documento in `admins` e sono quattro:

| Ruolo | Cosa può fare |
|---|---|
| `admin` | tutto |
| `segreteria` | pazienti, medici, ticket, WhatsApp, statistiche marketing |
| `medico` | vedere i medici attivi, chiamare il paziente, leggere i propri pazienti |
| `sala-attesa` | sola lettura dei medici attivi (schermo in sala d'attesa) |

## Realtime (Socket.IO)

Il server espone Socket.IO sullo stesso host e sulla stessa porta dell'API.

**Stanze**

| Evento client | Stanza | Chi la usa |
|---|---|---|
| `joinSegreteria` | `segreteria` | Postazione segreteria: riceve subito l'ultimo elenco pazienti |
| `joinSala` | `sala-attesa` | Schermo in sala d'attesa |
| `joinStudio`, argomento `studyId` | `studio-<studyId>` | Postazione del medico |

**Eventi emessi dal server**

| Evento | Quando | Payload |
|---|---|---|
| `patientsSnapshot` | Alla connessione in `segreteria` e a ogni variazione della collezione `patients` (listener Firestore attivo all'avvio) | Array di pazienti |
| `patientChanged` | Creazione, chiamata, arrivo, modifica, archiviazione di un paziente | `{ id, ...campi cambiati }` |
| `patientRemoved` | Eliminazione di un paziente | `{ id }` |
| `doctorsUpdated` | Medico aggiunto, modificato o rimosso | nessuno |
| `ticketTemplateUpdated` | Salvataggio del template ticket | template aggiornato |

Esempio minimo lato client:

```js
import { io } from "socket.io-client";

const socket = io("https://allmed-backend.onrender.com", { transports: ["websocket"] });
socket.emit("joinSegreteria");
socket.on("patientsSnapshot", (patients) => console.log(patients));
socket.on("patientChanged", (patch) => console.log(patch));
```

> Il listener Firestore che alimenta `patientsSnapshot` viene creato all'avvio e filtra i
> pazienti con stato `prenotato`, `in_attesa`, `in_visita`, `completato`, `in_archivio`
> ordinati per `assigned_number`. Se Firestore non è raggiungibile all'avvio, l'elenco
> realtime resta vuoto finché il processo non viene riavviato.

## Dati su Firestore

| Collezione | Campi principali |
|---|---|
| `admins` | `username`, `password` (hash bcrypt), `role`, `avatarUrl` |
| `doctors` | `name`, `study`, campi aggiornati da `PUT /doctors/:id/call` |
| `doctor-list` | `name` — elenco dei medici prenotabili, anche non ancora attivi |
| `patients` | `full_name`, `assigned_number`, `appointment_time`, `status`, `assigned_doctor_name`, `assigned_doctor_id`, `phone`, `last_visit_date` |
| `ticketTemplates/default` | template del ticket stampato |
| `whatsapp_messages` | `patient_id`, `patient_name`, `phone`, `chat_id`, `short_hash`, `patient_slug`, `sent_at`, `message_id`, `clicked_at`, `click_ip`, `click_user_agent`, `landing_link` |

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
- **Rimuovi `FIREBASE_CONFIG`** se presente: è la causa più frequente di login rotto dopo
  un riavvio.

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
| `401 Nessun utente` con credenziali giuste | Utente assente in `admins`, oppure progetto Firebase sbagliato | Controlla `project_id` nella chiave di servizio e il contenuto di `admins`. |
| `403 Accesso negato` su ogni chiamata | Header `Authorization` mancante o token scaduto (12 ore) | Rifai il login. |
| `403` solo su alcune rotte | Ruolo dell'utente non ammesso | Controlla il campo `role` in `admins`. |
| L'invio WhatsApp risponde `503` | `OPENWA_API_KEY` o `OPENWA_SESSION_ID` mancanti | Configura le variabili; verifica lo stato con `GET /whatsapp/status`. |
| L'invio WhatsApp risponde `502` | OpenWA irraggiungibile o sessione disaccoppiata | Apri il monitor sul PC della clinica: se la card dice "QR da scansionare", usa **Mostra QR**. |
| I link nei messaggi puntano a `localhost` | `BACKEND_PUBLIC_URL` non impostata | Impostala su Render e ridispiega. |
| I link di tracking portano sempre alla home del sito | `short_hash` non trovato in `whatsapp_messages` | Controlla che il documento sia stato salvato: l'errore di Firestore sull'invio viene loggato ma non blocca il messaggio. |
| Il frontend non vede gli aggiornamenti in tempo reale | Socket non connesso o listener Firestore caduto | Controlla i log Render per `[WS] Client connesso` e `[onSnapshot] Errore listener`. |

## Note di sicurezza e limiti noti

- **CORS aperto** (`origin: true`, credenziali ammesse): chiunque conosca l'URL può
  chiamare l'API. La protezione reale è il JWT, non il CORS.
- **`POST /auth/register` è pubblico e non assegna un ruolo**: un utente creato così non
  potrà usare le rotte protette. Non è usato dal frontend; se non serve, va rimosso.
- **`DELETE /patients` svuota l'intera collezione** senza conferme lato server.
- **Le password sono hash bcrypt** (costo 10) nella collezione `admins`, mai in chiaro.
- **`dist/` versionato**: necessario al deploy, ma significa che il codice eseguibile è nel
  repository. Non committare mai `dist/` senza il corrispondente `src/`.
- **`firebase.json` punta a una cartella `functions/` che non esiste**: le Cloud Functions
  non sono usate. Il file è un residuo della configurazione Firebase CLI.
- **`/uploads` è una rotta statica legacy**: le immagini promozionali oggi vanno su Cloud
  Storage, quindi quella cartella non serve più. I file in `src/uploads/` sono storici.
- **Nessun test automatico**: `npm test` è il placeholder di npm.

## Struttura del repository

```
src/
  index.ts              avvio Express, Socket.IO, listener Firestore, montaggio rotte
  firebase.ts           init Firebase Admin, caricamento credenziali, auto-recovery
  routes/
    auth.ts             login, register, me, middleware token e ruoli
    patients.ts         pazienti, chiamata, arrivo, archiviazione, import massivo
    doctors.ts          medici attivi e elenco nomi disponibili
    ticket.ts           template ticket e upload immagine promozionale
    whatsapp.ts         invio messaggi e stato OpenWA
    marketing.ts        redirect di tracking e statistiche
    ping.ts             health check
dist/                   output di `tsc`, versionato (usato dal deploy)
firebase.json           residuo Firebase CLI (Functions non usate)
tsconfig.json
```
