# AllMed — Backend (on-prem)

API e canale realtime del gestionale della clinica **ALLMEDfisio**.

Il backend gira sul server della clinica e usa **AllMedDB** (SQL Server) per i dati
operativi. Medistudio (`stMedicoDB`) viene letto **in sola lettura** per agenda e
anagrafica; la coda (`prenotato → in_attesa → in_visita → completato → in_archivio`)
resta in AllMed.

```
┌──────────────────────┐        HTTP + WebSocket        ┌─────────────────────────────┐
│  allmed-frontend     │ ─────────────────────────────▶ │  allmed-backend (on-prem)   │
│  Ionic / Angular     │ ◀───────────────────────────── │  Express + Socket.IO        │
└──────────────────────┘        eventi in tempo reale  └──────────────┬──────────────┘
                                                                      │
                          ┌───────────────────────────────────────────┼──────────────────┐
                          │                                           │                  │
                   SQL Server locale                            OpenWA :2785        /uploads
                   ├── AllMedDB (lettura/scrittura)              (WhatsApp)         (immagini ticket)
                   └── stMedicoDB (sola lettura, Medistudio)
```

- **Frontend**: <https://github.com/allmedfisio/allmed-frontend>
- **Backend**: on-prem, raggiungibile dal frontend tramite `BACKEND_PUBLIC_URL`
- **Monitor WhatsApp**: repo `allmed-whatsapp-monitor`, gira sul PC della clinica
- **Unica esposizione su Internet**: OpenWA (Tailscale Funnel) e la route pubblica
  `/r/:slug/:hash` per il tracking delle recensioni.

## Indice

1. [Stack](#stack)
2. [Avvio in locale / primo setup](#avvio-in-locale--primo-setup)
3. [Variabili d'ambiente](#variabili-dambiente)
4. [Script](#script)
5. [API](#api)
6. [Autenticazione e ruoli](#autenticazione-e-ruoli)
7. [Realtime (Socket.IO)](#realtime-socketio)
8. [Dati su AllMedDB](#dati-su-allmeddb)
9. [Deploy on-prem](#deploy-on-prem)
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
| SQL Server | AllMedDB on-prem, driver `mssql` 11 |
| Autenticazione | `jsonwebtoken` (JWT, 12 ore) + `bcryptjs` |
| Upload | `multer` (in memoria, poi disco locale; max 5 MB, solo immagini) |
| Sicurezza HTTP | `helmet`, CORS con allowlist, `express-rate-limit` |
| Validazione | `zod` (schemi strict) + `sanitize-html` (promo ticket) |
| CORS | allowlist di origini (`CORS_ORIGINS`; default sviluppo + `https://app.allmedfisio.it`) |
| Limite body | JSON 1 MB, form 100 KB |
| Realtime | polling SQL ogni 2 s (configurabile) con diff e stessi eventi Socket.IO |

## Avvio in locale / primo setup

Serve un'istanza SQL Server raggiungibile e un database **AllMedDB** vuoto.

### 1. Creare database, login e schema

Il modo più rapido è lo script (serve un login con `dbcreator` + `securityadmin`,
ad esempio `sa`):

```powershell
$env:SQL_ADMIN_USER = 'sa'
$env:SQL_ADMIN_PASSWORD = '<password admin>'
$env:DB_PASSWORD = '<password robusta per allmed_app>'
node scripts/setup-allmed.js
```

Lo script è idempotente: crea `AllMedDB` se manca, crea o aggiorna il login
`allmed_app`, lo aggiunge a `db_owner` e applica `docs/db/allmed-schema.sql`.

In alternativa, da SSMS o `sqlcmd`, con un login privilegiato (una volta sola):

```sql
CREATE DATABASE AllMedDB;
GO
CREATE LOGIN allmed_app WITH PASSWORD = '<password robusta>';
GO
USE AllMedDB;
CREATE USER allmed_app FOR LOGIN allmed_app;
ALTER ROLE db_owner ADD MEMBER allmed_app;
GO
```

Poi eseguire lo schema completo:

```text
docs/db/allmed-schema.sql        (nel workspace di progetto, accanto al backend)
```

Lo script è idempotente e non distruttivo. Crea tabelle, sequenza, indici e la vista
`v_patients_today`. Imposta anche la compatibilità del database a 160 (SQL Server 2022),
necessaria per sequenze e funzioni moderne.

> In produzione è preferibile che `allmed_app` non sia `db_owner`: basta un ruolo con
> `SELECT/INSERT/UPDATE/DELETE` sullo schema `dbo` e `UPDATE` sulla sequenza
> `dbo.PatientNumberSeq`. `db_owner` serve solo per eseguire lo schema la prima volta.

### 2. Configurare il backend

```bash
npm ci
cp .env.example .env       # PowerShell: Copy-Item .env.example .env
```

Compilare almeno `JWT_SECRET_KEY`, `DB_PASSWORD` e `BACKEND_PUBLIC_URL`.
Nessun segreto va committato: `.env` è in `.gitignore`.

### 3. Compilare e creare il primo utente

```bash
npm run build

# PowerShell
$env:ADMIN_USERNAME = 'admin'
$env:ADMIN_PASSWORD = 'una-password-lunga-e-casuale'
$env:ADMIN_ROLE     = 'admin'
npm run db:seed-admin
```

Lo script salva solo l'hash bcrypt in `dbo.admins`; la password resta nella variabile
d'ambiente e non finisce nel repository.

### 4. Avviare

```bash
npm start          # node dist/index.js
```

Il server ascolta sulla porta `PORT` (default **5000**). Verifica:

```bash
curl http://localhost:5000/ping          # pong
curl http://localhost:5000/ping/health   # stato AllMedDB + uptime
```

Per lo sviluppo con ricarica automatica:

```bash
npx ts-node-dev --respawn --transpile-only src/index.ts
```

> `npm run dev` richiama `ts-node-dev`, che **non è tra le dipendenze** del progetto:
> su un clone pulito fallisce. Usa `npx` come sopra, oppure `npm run build && npm start`.

## Variabili d'ambiente

Nessun valore è versionato: `.env`, `firebase-key.json` e `src/firebase-key.json` sono in
`.gitignore`. Il file di riferimento è **`.env.example`**.

| Nome | Obbligatoria | A cosa serve |
|---|---|---|
| `PORT` | no | Porta HTTP. Default `5000`. Sul PC clinica usare `5050` (la 5000 è occupata da HelpWire). |
| `HOST` | no | Interfaccia di ascolto. Default `0.0.0.0`; con Funnel/reverse proxy locali usare `127.0.0.1`. |
| `JWT_SECRET_KEY` | **sì** | Segreto con cui vengono firmati i token di login. Minimo 32 caratteri; se manca o è più corto il processo termina all'avvio. Se cambia, tutti gli utenti devono rifare l'accesso. |
| `JWT_EXPIRES_IN` | no | Durata dei token (default `12h`). |
| `CORS_ORIGINS` | no | Elenco separato da virgole delle origini autorizzate (es. `https://allmed.example.local`). Se assente usa l'allowlist predefinita con localhost di sviluppo. |
| `TRUST_PROXY` | no | `true` solo se il backend sta dietro un reverse proxy fidato (IIS/Caddy/Nginx). Default **false**: senza proxy, accettare `X-Forwarded-For` permetterebbe di falsificare l'IP del rate limit. |
| `DB_SERVER` | **sì** | Host di SQL Server. Default `localhost`. |
| `DB_PORT` | no | Porta SQL Server. Default `1433`. |
| `DB_NAME` | no | Nome del database. Default `AllMedDB`. |
| `DB_USER` | **sì** | Login SQL applicativo (es. `allmed_app`). |
| `DB_PASSWORD` | **sì** | Password del login SQL. Solo da `.env`/ambiente. |
| `DB_ENCRYPT` | no | Crittografia della connessione. Default `true`; in LAN con certificato self-signed si può impostare `false`. |
| `DB_TRUST_CERT` | no | Accetta certificati self-signed. Default `true`. |
| `DB_POOL_MAX` | no | Connessioni massime nel pool. Default `10`. |
| `DB_CONNECT_TIMEOUT_MS` | no | Timeout di connessione. Default `15000`. |
| `DB_REQUEST_TIMEOUT_MS` | no | Timeout di una query. Default `15000`. |
| `REALTIME_POLL_MS` | no | Intervallo di polling SQL per il realtime. Default `2000`. Sul PC clinica è impostato a **500 ms** per la reattività. |
| `REALTIME_DISABLED` | no | `1` disattiva il polling: serve solo ai test locali senza database. |
| `BACKEND_PUBLIC_URL` | **sì per tracking e immagini** | URL pubblico del backend. Serve a costruire i link `/r/...` dei messaggi WhatsApp e l'URL delle immagini del ticket. In produzione deve essere **HTTPS**. Se manca, usa `http://localhost:5000`. |
| `PUBLIC_TRACKING_BASE_URL` | no | Base dei soli link di recensione WhatsApp (es. `https://link.allmedfisio.it`). Se vuota usa `BACKEND_PUBLIC_URL`. |
| `UPLOADS_DIR` | no | Cartella scrivibile per le immagini del ticket. Default `dist/uploads` (o `src/uploads` in sviluppo). Utile se il servizio gira da una cartella in sola lettura. |
| `OPENWA_API_URL` | sì per WhatsApp | Base URL delle API OpenWA, con `/api` finale (default `http://localhost:2785/api`). |
| `OPENWA_API_KEY` | sì per WhatsApp | Header `X-API-Key` verso OpenWA. |
| `OPENWA_SESSION_ID` | sì per WhatsApp | ID della sessione WhatsApp da usare per l'invio. |
| `WHATSAPP_SCHEDULER_DISABLED` | no | `1` spegne lo scheduler dell'invio automatico recensioni (solo test locali). Default: attivo. |
| `DAY_ROLLOVER_DISABLED` | no | `1` spegne la chiusura automatica di fine giornata (medici e visite alle 19:50, pulizia completati alle 20:15 Europe/Rome; solo test locali). Default: attivo. |

Senza `OPENWA_API_KEY` o `OPENWA_SESSION_ID` il resto del gestionale funziona: solo
l'invio WhatsApp risponde `503` con l'anteprima del messaggio.

## Script

| Comando | Cosa fa |
|---|---|
| `npm run build` | Compila `src/` in `dist/` con `tsc`. **Va eseguito prima di ogni avvio che modifica `src/`.** |
| `npm start` | Avvia `node dist/index.js`. |
| `npm run dev` | Avvio con ricarica automatica (richiede `ts-node-dev`, vedi sopra). |
| `npm run db:seed-admin` | Crea/aggiorna un utente in `dbo.admins` leggendo `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_ROLE`. |
| `npm run db:setup` | Crea `AllMedDB`, il login `allmed_app` e applica lo schema con un login privilegiato (`SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD`, `DB_PASSWORD`). |
| `npm run medistudio:preview` | Anteprima **in sola lettura** dell'agenda Medistudio, senza scrivere nulla. |
| `npm run medistudio:sync` | Sync Medistudio → AllMedDB in **dry-run**: legge e mostra, non scrive. |
| `npm run medistudio:sync:apply` | Applica il sync Medistudio → AllMedDB (usato dal servizio `AllMedSync`). |
| `npm run migrate:firestore` | Migrazione Firestore → AllMedDB in **dry-run**: legge e valida, non scrive. |
| `npm run migrate:firestore:apply` | Applica la migrazione Firestore → AllMedDB. |
| `npm run migrate:fase0` | Migrazione Fase 0 (stato `annullato`, `medistudio_event`, contatori sync) in **dry-run**. |
| `npm run migrate:fase0:apply` | Applica la migrazione Fase 0. Idempotente. |
| `npm run migrate:fase1` | Migrazione Fase 1 (`patients.source/completed_at/whatsapp_sent_at/whatsapp_attempts`, `doctors.manual/manual_on/removed_on/study_override_on`, backfill `source='manual'`) in **dry-run**. |
| `npm run migrate:fase1:apply` | Applica la migrazione Fase 1. Idempotente. |

> **`dist/` è versionato di proposito.** Il deploy on-prem si appoggia ai file compilati
> presenti nel repository. Se modifichi `src/` e non ricompili, il server esegue il codice
> vecchio. Non aggiungere `dist/` al `.gitignore`.

## API

Tutte le rotte sono relative all'URL del backend. Salvo diversa indicazione richiedono
l'header `Authorization: Bearer <token>`; tra parentesi i ruoli ammessi.

### Autenticazione

| Metodo | Percorso | Auth | Descrizione |
|---|---|---|---|
| `POST` | `/auth/login` | pubblica | Body `{ username, password }` → `{ token }` valido 12 ore. Qualsiasi credenziale errata risponde `401 { error: "Credenziali non valide" }` (nessuna distinzione tra utente assente e password sbagliata). Limitato a 10 tentativi ogni 15 minuti per IP. |
| `GET` | `/auth/me` | qualsiasi ruolo | Profilo dell'utente del token → `{ name, avatarUrl }` (`avatarUrl` omesso se assente). |

### Pazienti

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/patients` | admin, segreteria | Crea un paziente (`source = 'manual'`). Body: `full_name`, `assigned_doctor` (id **o** nome), `appointment_time` (`YYYY-MM-DDTHH:mm[:ss]`), `status`, `phone` (opzionale). Il numero di coda è assegnato dalla sequenza `PatientNumberSeq`. `409` se esiste già un paziente con lo stesso nome (case-insensitive) e lo stesso orario. |
| `POST` | `/patients/bulk` | admin, segreteria | Import massivo: body `{ data: [...] }`, massimo **500** righe. Salta i duplicati (stesso nome + stesso orario) senza errore. Risponde `{ created, processed }`. |
| `GET` | `/patients/waiting` | admin, segreteria | Tutti i pazienti ordinati per `assigned_number`. |
| `PUT` | `/patients/:id/call` | admin, segreteria, medico | Chiama il paziente: porta a `in_visita` e completa automaticamente l'eventuale paziente già in visita dello stesso medico, in un'unica transazione. Sul completato imposta `completed_at` (base dell'invio WhatsApp automatico); tornando `in_visita` lo azzera. |
| `PUT` | `/patients/:id/arrive` | admin, segreteria | Segnala l'arrivo: da `prenotato` a `in_attesa`, risolvendo e salvando `assigned_doctor_id`. `400` se il medico non è attivo. |
| `PUT` | `/patients/:id/doctor` | admin, segreteria | Riassegna il medico di un paziente `prenotato`, `in_attesa` o `in_visita`. Body `{ doctor_id }`. `409` se il paziente è completato/archiviato, se il medico non è attivo o se ha già un paziente `in_visita`. |
| `GET` | `/patients/doctor/:doctorId` | admin, segreteria, medico | `{ current, next }`: paziente in visita e prossimo in attesa (per `appointment_time`). |
| `GET` | `/patients/study/:studyId` | admin, segreteria, medico | **Deprecata**, risponde `410`. Usa `/patients/doctor/:doctorId`. |
| `PUT` | `/patients/:id` | admin, segreteria | Aggiornamento parziale con whitelist: `full_name`, `assigned_doctor_name`, `appointment_time`, `phone`. Campi extra o sconosciuti vengono rifiutati con `400`. |
| `PUT` | `/patients/:id/archive` | admin, segreteria | Archivia: `status: "in_archivio"`, `last_visit_date` odierna (Europe/Rome), `assigned_doctor_name` consolidato. |
| `DELETE` | `/patients/:id` | admin, segreteria | Elimina il paziente. La rimozione viene propagata dal polling realtime con `patientRemoved`. |

> La vecchia `DELETE /patients` (svuotamento completo) è stata rimossa: risponde `404`.

### Sync Medistudio

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `GET` | `/sync/status` | admin, segreteria | Ultimo giro di sync: `stale`, `ageSeconds`, `pendingEvents`, conteggi e `lastRun`. `stale` è vero oltre 2 minuti. |
| `POST` | `/sync/patients/:id/ack` | admin, segreteria | Presa visione di un badge `medistudio_event`: azzera solo il badge, senza toccare stato, numero o orario. |

### Medici

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/doctors` | admin, segreteria | Aggiunta manuale o riattivazione: upsert per `medistudio_doctor_id` (o per nome se assente). Se il medico esiste già lo riattiva sulla stessa riga (`active = 1`, `removed_on = NULL`, studio e override aggiornati per oggi), senza duplicati e conservando l'id a cui sono legati i pazienti. Imposta `manual = 1`, `manual_on = oggi`: resta attivo per tutta la giornata anche senza presenza in Medistudio. Body `{ name, study }`, entrambi obbligatori. |
| `GET` | `/doctors/active-doctors` | tutti | Medici attivi presenti in `dbo.doctors` (esclusi quelli con `obsoleto`/`nascosto_agenda` in `medistudio_doctors`). Include `manual: boolean`. |
| `PUT` | `/doctors/:id/call` | admin, segreteria, medico | Salva `last_patient` sul medico. Il body accetta solo `{ last_patient }`. |
| `PUT` | `/doctors/:id/study` | admin, segreteria | Cambia lo studio del medico **solo per oggi** (`study_override_on = oggi`). Body `{ study }`. Il sync non lo sovrascrive fino al giorno successivo. |
| `DELETE` | `/doctors/:id` | admin, segreteria | Nasconde il medico **solo per oggi** (`active = 0`, `removed_on = oggi`). Non cancella la riga e non tocca i pazienti; domani il sync lo riattiva se in turno. |
| `GET` | `/doctors/all-doctors` | admin, segreteria | Unione tra `medistudio_doctors` (attivi: `obsoleto=0`, `nascosto_agenda=0`) e i `doctors` attivi, ordinata per cognome. I medici non ancora attivi hanno `id: "medistudio-<id>"`, `study` da Medistudio e `medistudio_doctor_id`. |
| `GET` | `/doctors/doctor-list` | admin, segreteria | Medici da `medistudio_doctors` con `{ medistudio_doctor_id, name, study }`; esclusi `obsoleto`/`nascosto_agenda` e `INFERMERIA`. |

### Ticket

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `GET` | `/ticket` | admin, segreteria | Template corrente (`ticket_templates`, riga `id = 1`). |
| `PUT` | `/ticket` | admin, segreteria | Aggiorna il template in merge. `headerText`/`footerText` sono ridotti a testo semplice, `promoHtml` è sanitizzato con whitelist, `headerImageUrl` deve essere HTTPS e `primaryColor` un colore hex. |
| `POST` | `/ticket/promo-image` | admin, segreteria | `multipart/form-data`, campo `image`. Solo JPG/PNG/WEBP/GIF fino a **5 MB**, nome file UUID. Salva in `uploads/ticket-promos/` e risponde `{ url }` pubblico (`/uploads/...`). |

> Le immagini non vanno più su Cloud Storage. La cartella `uploads/` è locale e va
> inclusa nei backup. `BACKEND_PUBLIC_URL` deve essere HTTPS perché l'URL salvato nel
> template superi la validazione `headerImageUrl`.

### WhatsApp e marketing

| Metodo | Percorso | Ruoli | Descrizione |
|---|---|---|---|
| `POST` | `/whatsapp/send` | admin, segreteria | Body `{ phoneNumber, patientName, landingLink?, patientId? }`, validato con zod. Normalizza il numero (prefisso `39`, solo cifre), accetta solo link HTTPS verso `allmedfisio.it`, genera un `short_hash` casuale a **64 bit**, invia via OpenWA e registra il messaggio. `409` se il paziente ha `sms_optout`. A invio riuscito aggiorna `patients.whatsapp_sent_at`. `503` se OpenWA non è configurato, `502` se OpenWA risponde male. Limite: 60 invii/ora per IP. |
| `GET` | `/whatsapp/status` | admin, segreteria | `{ connected, session }` oppure `{ connected: false, ... }`. |
| `GET` | `/r/:patientSlug/:shortHash` | **pubblica** | Link di tracking inserito nel messaggio. Registra il primo clic (`clicked_at`), **senza IP e user agent**, e reindirizza `302` alla landing ufficiale. Hash malformato o assente → home del sito. |
| `GET` | `/marketing/stats?days=30` | admin, segreteria | `{ total_sent, total_clicked, click_rate, by_day[], recent[20] }` sui messaggi WhatsApp. `days` è limitato a 1–365 e le righe lette a 5000. |

**Invio automatico recensioni** (`src/whatsapp-scheduler.ts`): avviato con il backend
salvo `WHATSAPP_SCHEDULER_DISABLED=1`. Ogni 30 s cerca i pazienti `completato` con
`completed_at` da almeno 10 minuti, `whatsapp_sent_at IS NULL`, `whatsapp_attempts < 3`,
telefono presente, `sms_optout = 0`, non provvisori e non promemoria; invia con lo stesso
`sendReviewMessage` dell'invio manuale (link `PUBLIC_TRACKING_BASE_URL` o
`BACKEND_PUBLIC_URL`) e a invio riuscito valorizza `patients.whatsapp_sent_at` (icona verde
in segreteria). Ogni fallimento incrementa `whatsapp_attempts`. Gli invii partono solo
**dalle 08:00 alle 20:15 (Europe/Rome, 20:15 escluso)**. I medici e l'ultima visita vengono
chiusi **alle 19:50**: l'ultimo paziente passa a `completato` in tempo utile perché la
recensione parta 10 minuti dopo (intorno alle 20:00), prima che il telefono possa essere
spento. Dalle 20:15 si riprende la mattina alle 08:00.

**Fine giornata** (`src/day-rollover.ts`): avviato con il backend salvo
`DAY_ROLLOVER_DISABLED=1`; la clinica chiude alle 20:00.
- **Alle 19:50 (Europe/Rome)** disattiva tutti i medici ancora attivi e porta a `completato`
  i pazienti ancora `in_visita` (con `completed_at` valorizzato), così l'ultimo paziente
  della giornata compare in "Visite completate" e la recensione WhatsApp parte 10 minuti
  dopo. Azzera `doctors.last_patient` quando il medico non ha più pazienti in visita. I
  medici non vanno rimossi a fine giornata: il sync li riattiva il giorno dopo in base ai
  turni e, dalle 19:50, non riattiva nessuno fino al giorno successivo.
- **Alle 20:15 (Europe/Rome)** svuota "Visite completate": elimina i pazienti `completato`
  che hanno ancora un prossimo appuntamento (un'altra riga futura in `dbo.patients`, stesso
  `medistudio_patient_id`, codice fiscale o nome normalizzato) e archivia (`in_archivio`,
  `last_visit_date = oggi`) quelli senza prossimi appuntamenti, come il pulsante del
  follow-up. I promemoria e gli appuntamenti annullati non contano come prossimo
  appuntamento.

### Diagnostica

| Metodo | Percorso | Auth | Descrizione |
|---|---|---|---|
| `GET` | `/ping` | pubblica | `pong` in testo. |
| `GET` | `/ping/health` | pubblica | `{ status, database: { reachable, responseMs }, uptime }`. In caso di errore risponde `503` senza dettagli interni. |

## Autenticazione e ruoli

- Il login restituisce un JWT firmato con `JWT_SECRET_KEY`, valido **12 ore**, con payload
  `{ id, username, role, iat, exp }`. Non esiste refresh token né revoca: per disconnettere
  tutti basta cambiare il segreto.
- Il token va inviato come `Authorization: Bearer <token>`.
- Due middleware in `src/routes/auth.ts`: `authenticateToken` (verifica firma e scadenza,
  altrimenti `401`) e `authorizeRoles(...)` (controlla `req.user.role`, altrimenti `403`).
- La scadenza è applicata anche ai socket: alla scadenza del JWT la connessione viene chiusa.
- I ruoli sono un campo di `dbo.admins` e sono quattro:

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
io("https://allmed.example.local", {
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
| `patientsSnapshot` | Stanza `segreteria`, al join e alla prima lettura SQL | Array completo dei pazienti |
| `patientChanged` | Stanza `segreteria` | Paziente completo |
| `patientRemoved` | Stanza `segreteria` | `{ id }` |
| `salaSnapshot` | Stanza `sala-attesa`, al join e a ogni modifica | `[{ id, assigned_number, assigned_doctor_id, status, appointment_time }]` |
| `studioSnapshot` | Stanza `studio-<id>`, al join e a ogni modifica | `[{ id, full_name, assigned_number, assigned_doctor_id, status, appointment_time }]` |

Esempio minimo lato client:

```js
import { io } from "socket.io-client";

const socket = io("https://allmed.example.local", {
  transports: ["websocket"],
  auth: { token },
});

socket.on("connect", () => socket.emit("joinSegreteria"));
socket.on("patientsSnapshot", (patients) => console.log(patients));
socket.on("patientChanged", (patch) => console.log(patch));
```

> SQL Server non ha listener push come Firestore. `src/realtime.ts` legge pazienti e
> medici ogni `REALTIME_POLL_MS` (default 2 s), confronta lo snapshot precedente ed emette
> solo i diff. La prima lettura riuscita popola gli elenchi; se SQL non è raggiungibile,
> i log vengono limitati a un messaggio al minuto e il polling continua a ritentare.

## Dati su AllMedDB

| Tabella | Campi principali |
|---|---|
| `dbo.admins` | `username`, `password_hash` (bcrypt), `role`, `avatar_url` |
| `dbo.doctors` | `name`, `study`, `last_patient`, `medistudio_doctor_id`, `manual`, `manual_on`, `removed_on`, `study_override_on` — attivi automatici da `PresenzeMedici` (fallback appuntamenti), override solo per oggi |
| `dbo.medistudio_doctors` | `medistudio_doctor_id`, `name`, `study`, `obsoleto`, `nascosto_agenda` - medici sincronizzati da Medistudio |
| `dbo.patients` | `full_name`, `assigned_number`, `appointment_time`, `status`, `assigned_doctor_name`, `assigned_doctor_id`, `phone`, `last_visit_date`, `source` (`medistudio`/`manual`), `completed_at`, `whatsapp_sent_at`, `whatsapp_attempts`, dati Medistudio (`medistudio_event` incluso) |
| `dbo.ticket_templates` | template del ticket stampato (riga unica `id = 1`) |
| `dbo.whatsapp_messages` | `patient_id`, `patient_name`, `phone`, `chat_id`, `short_hash`, `patient_slug`, `sent_at`, `message_id`, `clicked_at`, `landing_link` |
| `dbo.sync_log` | esito di ogni sync agenda Medistudio |

**Ciclo di vita del paziente**

```
prenotato ──arrive──▶ in_attesa ──call──▶ in_visita ──(chiamata del successivo)──▶ completato
                                                                                        │
                                                                                    archive
                                                                                        ▼
                                                                                   in_archivio
```

Quando la chiamata completa il precedente `in_visita` imposta `completed_at`; lo
scheduler WhatsApp invia la recensione 10 minuti dopo. Alle 19:50 l'ultimo paziente
`in_visita` viene completato d'ufficio e alle 20:15 i `completato` vengono eliminati se
hanno un prossimo appuntamento o archiviati per il follow-up se non ne hanno.
`assigned_number` è globale e progressivo: lo assegna la sequenza `dbo.PatientNumberSeq`,
in modo atomico, al momento dell'inserimento (per gli `in_attesa`).

**Ora e fuso**

`appointment_time`, `appointment_end` e `last_visit_date` sono **ora locale Europe/Rome
senza fuso**. Il driver restituisce un `Date` i cui componenti UTC coincidono con l'ora
salvata: `src/lib/dates.ts` li formatta senza convertire il fuso. I timestamp tecnici
(`sent_at`, `clicked_at`) sono UTC e vengono esposti con la `Z` finale.

## Deploy on-prem

### Dove gira il backend

Sul PC clinica `desk` (RCAMF01, 100.86.232.104): il server SQL `MEDISTUDIO`
(192.168.20.243) non è amministrabile dall'utente. Il backend sta in
`C:\AllMed\backend`, ascolta su `127.0.0.1:5050` (la 5000 è occupata da
HelpWire) ed è esposto da `tailscale funnel --bg --https=10000 5050` →
`https://desk.taild8427a.ts.net:10000`. OpenWA resta su `desk`
(`http://127.0.0.1:2785/api`); il SQL è raggiunto via LAN su
`192.168.20.243:50484`.

Render ora serve solo il redirect dei vecchi link `/r/...`
(`render-redirect/`); il backend operativo è quello on-prem.

Il sync Medistudio gira come servizio **`AllMedSync`** (NSSM, loop ogni 30 s,
`dist\medistudio-sync.js --apply --loop`), log in
`C:\AllMed\logs\medistudio-sync.log`; legge `stMedicoDB` con `stmedico_ro` e
scrive solo su AllMedDB. I pazienti importati sono `prenotato` senza numero:
il numero di coda viene assegnato all'arrivo. Una disdetta di un `prenotato`
lo porta ad `annullato`; per `in_attesa`/`in_visita` il sync non cambia stato
né numero e imposta `medistudio_event` (`annullato`/`spostato`), da gestire in
segreteria. Il change detection evita update inutili; `sync_log` è conservato
7 giorni.

### Servizio Node

Il backend deve restare attivo anche dopo il logout. Due opzioni comuni:

```bash
# PM2
npm install -g pm2
pm2 start dist/index.js --name allmed-backend
pm2 save
pm2 startup
```

oppure **NSSM** su Windows, con:
- *Path*: `C:\Program Files\nodejs\node.exe`
- *Startup directory*: cartella del backend
- *Arguments*: `dist\index.js`
- variabili d'ambiente caricate dal `.env` nella stessa cartella.

Sul PC clinica è già installato: `C:\AllMed\nssm.exe`, servizio
**`AllMedBackend`** (LocalSystem, avvio automatico, restart su crash), log in
`C:\AllMed\logs\backend.log` e `backend.err.log`. Il `.env` è protetto con ACL
solo SYSTEM/Administrators.

### Reverse proxy HTTPS

Il frontend e il tracking devono parlare HTTPS. Esempio Caddy:

```caddyfile
allmed.example.local {
    reverse_proxy 127.0.0.1:5000
}
```

Con un proxy fidato impostare `TRUST_PROXY=true`, così rate limit e log vedono l'IP reale.

### Rete e SQL Server

- SQL Server deve ascoltare solo su localhost/LAN, **mai** esposto su Internet.
- L'accesso remoto alla clinica passa da Tailscale/VPN, non da un port forward.
- Sul PC clinica (`desk`) la porta **5000 è occupata da HelpWire**: usare
  `PORT=5050`. La Funnel libera è la **10000**:
  `tailscale funnel --bg --https=10000 5050` →
  `https://desk.taild8427a.ts.net:10000`.
- L'utente `stmedico_ro` serve solo al job di sync Medistudio (fase 5) ed è read-only.
- Timezone del server Windows: **Europe/Rome**, per coerenza con gli orari salvati.

### Backup

Automatico, ogni giorno alle **21:00** sul PC clinica:

- **AllMedDB**: `BACKUP DATABASE` con `CHECKSUM`, scritto via SMB su
  `\\<desk>\AllMedBackup$\db` (fuori dal disco del server SQL). SQL Server
  Express non supporta la compressione, quindi ogni file e di ~9 MB;
- **uploads/**: zip giornaliero nella stessa share;
- rotazione: 30 backup giornalieri + 12 mensili per entrambi.

L'attivita pianificata si chiama `AllMedBackup` (gira come `SYSTEM`) e scrive
in `C:\AllMed\logs\backup.log`. Setup, share, verifica di ripristino e limiti:
`deploy/clinic-windows/backup.md`.

Backup manuale di emergenza (da eseguire sul server SQL):

```sql
BACKUP DATABASE AllMedDB
TO DISK = 'C:\Program Files\Microsoft SQL Server\MSSQL16.MEDINFORMATICA\MSSQL\Backup\AllMedDB_manuale.bak'
WITH INIT, CHECKSUM;
```

### Procedura di rilascio

Il deploy è automatico. Sul PC della clinica gira il servizio NSSM
**`AllMedDeploy`**, che ogni 2 minuti controlla `origin/main`, aggiorna
`C:\AllMed\backend` e riavvia backend e sync (con rollback se il health check
fallisce). Se il commit non cambia i file distribuiti (solo documentazione o
script) non riavvia nulla, aggiorna solo il segnalibro del commit. Vedi
`deploy/clinic-windows/README.md`.

```bash
npm ci
npm run build          # obbligatorio: il dist/ compilato è versionato
git add -A
git commit -m "feat: ..."
git push               # entro ~2 minuti la clinica è aggiornata
```

Verifica:

```bash
curl https://allmed.example.local/ping         # pong
curl https://allmed.example.local/ping/health  # status ok
```

Controllo manuale o rilascio immediato senza aspettare il loop:

```powershell
powershell -ExecutionPolicy Bypass -File C:\AllMed\deploy\deploy-backend.ps1 -Once
Get-Content C:\AllMed\logs\deploy.log -Tail 20
```

## Diagnostica

| Sintomo | Causa probabile | Rimedio |
|---|---|---|
| Il processo non parte: `[CONFIG] JWT_SECRET_KEY ...` | Variabile mancante o più corta di 32 caratteri | Imposta un segreto adeguato (`openssl rand -hex 64`). |
| `[DB] Configurazione mancante: imposta DB_USER e DB_PASSWORD` | `.env` incompleto | Compila `DB_USER` e `DB_PASSWORD`. |
| `[DB] Connessione fallita` | SQL Server spento, porta errata, firewall, login/password errati | Verifica `DB_SERVER`, `DB_PORT`, servizio SQL e credenziali. |
| `/ping/health` risponde `503` | Database non raggiungibile | Guarda i log `[DB]` e `[HEALTH]`. |
| `401 Credenziali non valide` con credenziali giuste | Utente assente in `dbo.admins` o password errata | Crea/aggiorna l'utente con `npm run db:seed-admin`. Il messaggio è volutamente generico. |
| `401 Sessione non valida o scaduta` | Header mancante o token scaduto (12 ore) | Rifai il login. |
| `403 Permesso negato` | Ruolo dell'utente non ammesso | Controlla `role` in `dbo.admins`. |
| `429 Troppi tentativi` | Rate limit login (10/15 min) o API (600/min) | Attendi la finestra; verifica `TRUST_PROXY`. |
| Il browser blocca le chiamate con errore CORS | Origine non inclusa in `CORS_ORIGINS` | Aggiungi l'origine esatta (schema + host, senza slash finale) e riavvia. |
| Socket rifiutato con `unauthorized` | Token assente, scaduto o firmato con un altro segreto | Rifai il login; se hai cambiato `JWT_SECRET_KEY`, tutti i token sono invalidati. |
| L'invio WhatsApp risponde `503` | `OPENWA_API_KEY` o `OPENWA_SESSION_ID` mancanti | Configura le variabili; verifica lo stato con `GET /whatsapp/status`. |
| L'invio WhatsApp risponde `502` | OpenWA irraggiungibile o sessione disaccoppiata | Apri il monitor sul PC della clinica: se la card dice "QR da scansionare", usa **Mostra QR**. |
| I link nei messaggi puntano a `localhost` | `BACKEND_PUBLIC_URL` non impostata | Impostala sull'URL HTTPS del backend. |
| I link di tracking portano sempre alla home del sito | `short_hash` non trovato in `whatsapp_messages` | Controlla il record; un errore di inserimento viene loggato ma non blocca il messaggio. |
| Il frontend non vede gli aggiornamenti in tempo reale | Socket non connesso o polling SQL in errore | Controlla i log `[WS] Client connesso` e `[REALTIME]`. |
| Le immagini del ticket non si vedono | `uploads/` mancante o `BACKEND_PUBLIC_URL` errata | Verifica la cartella e l'URL restituito da `POST /ticket/promo-image`. |

## Note di sicurezza e limiti noti

**Misure attive**

- **CORS con allowlist**: solo le origini configurate ricevono gli header CORS; il default
  copre lo sviluppo locale. Non è una difesa per client non-browser: la protezione reale
  resta il JWT.
- **Socket autenticato**: handshake JWT, stanze per ruolo, payload minimi, chiusura alla
  scadenza del token.
- **Helmet** con `x-powered-by` disattivato, limiti body, 404/error handler JSON senza stack
  trace, rate limit su login, API e invio WhatsApp.
- **Validazione e whitelist** con zod su pazienti, medici, ticket e WhatsApp;
  `PUT /patients/:id` non accetta campi arbitrari.
- **Query parametrizzate**: nessun valore interpolato nelle stringhe SQL.
- **Transazioni** per chiamata paziente e rimozione medico.
- **XSS ticket**: la promo è sanitizzata due volte (backend con whitelist, frontend con
  DOMPurify) e la stampa usa DOM/`textContent`, non `document.write`.
- **Upload**: solo immagini, max 5 MB, nome file UUID, cartella fissa.
- **Segreti**: nessuna password nel repository; `JWT_SECRET_KEY` è obbligatoria e validata
  all'avvio; `DB_PASSWORD` arriva solo dall'ambiente.
- **Data minimization**: il tracking WhatsApp non salva IP e user agent.

**Limiti residui**

- **JWT in `localStorage`**: resta esposto a XSS; la CSP dell'hosting riduce la superficie ma
  non sostituisce un refresh token in cookie `HttpOnly`.
- **Nessuna revoca token**: per invalidare tutti i token bisogna cambiare `JWT_SECRET_KEY`.
- **`dist/` versionato**: necessario al deploy, ma significa che il codice eseguibile è nel
  repository. Non committare mai `dist/` senza il corrispondente `src/`.
- **Polling realtime**: ogni 2 s vengono riletti tutti i pazienti. Con volumi molto grandi
  (decine di migliaia di righe) andrà introdotta una finestra temporale o il change tracking.
- **Nessun test automatico**: `npm test` è il placeholder di npm. La migrazione SQL è stata
  validata con smoke test e con un test di sintassi su tabelle temporanee.
- **Migrazione dati Firestore**: non automatica. Vedi la sezione seguente.
- **Dipendenze**: `npm audit` segnala vulnerabilità note (soprattutto transitive); la
  revisione è rimandata insieme agli aggiornamenti Angular/Electron.

### Migrazione dei dati Firestore

Il codice non usa più Firestore, ma i dati storici non vengono copiati da soli. Da decidere
prima del go-live:

| Collezione | Migrare? | Perché |
|---|---|---|
| `admins` | **sì** (o ricreare con `db:seed-admin`) | Senza utenti non si può fare login. Gli hash bcrypt sono compatibili. |
| `doctors`, `doctor-list` | **sì** | Storico: i `doctors` attivi e la vecchia `doctor-list`; oggi la lista medici arriva da `medistudio_doctors`. |
| `ticketTemplates/default` | **sì** | Altrimenti il ticket riparte dai valori di default. |
| `whatsapp_messages` | **sì se** i vecchi link `/r/...` devono continuare a funzionare | Conserva gli `short_hash` già inviati (anche quelli storici da 8 caratteri) e le statistiche. |
| `patients` | consigliato | Conserva archivio/follow-up e la coda in corso. |

Fino a quando la migrazione non è fatta, il nuovo `AllMedDB` parte vuoto: l'unico dato
indispensabile è almeno un utente creato con `npm run db:seed-admin`. Se invece migri gli
admin da Firestore, `db:seed-admin` non serve (usalo solo per aggiungere o resettare un
utente in seguito).

**Procedura consigliata**

1. Crea `AllMedDB`, il login `allmed_app` ed esegui `docs/db/allmed-schema.sql`
   (oppure `node scripts/setup-allmed.js`, che fa tutto con un login
   privilegiato).
2. Compila `DB_*` nel `.env` e verifica con `npm run build` + `npm start` (poi ferma).
3. Ferma il backend su Render e quello on-prem: durante la migrazione non devono
   esserci scritture concorrenti su Firestore né sul nuovo DB.
4. Controlla i conteggi di origine:
   ```bash
   node scripts/migrate-firestore.js --inventory
   ```
5. Esegui il dry-run e leggi il riepilogo:
   ```bash
   npm run migrate:firestore
   ```
6. Applica:
   ```bash
   npm run migrate:firestore:apply
   ```
7. Verifica i conteggi in SQL:
   ```sql
   SELECT 'admins', COUNT(*) FROM dbo.admins
   UNION ALL SELECT 'doctors', COUNT(*) FROM dbo.doctors
   UNION ALL SELECT 'medistudio_doctors', COUNT(*) FROM dbo.medistudio_doctors
   UNION ALL SELECT 'patients', COUNT(*) FROM dbo.patients
   UNION ALL SELECT 'whatsapp_messages', COUNT(*) FROM dbo.whatsapp_messages;
   ```
8. Riavvia il backend on-prem e passa il frontend all'URL locale (fase 7).

La migrazione è **idempotente**: i medici già presenti vengono riusati per nome, i pazienti
per nome + orario, i messaggi WhatsApp per `short_hash`. Puoi rieseguirla se si interrompe.
Lo script conserva anche gli `short_hash` storici da 8 caratteri, quindi i link `/r/...`
già inviati continuano a funzionare.

> Dopo la migrazione gli utenti devono **rifare il login**: gli admin ricevono nuovi UUID
> (gli ID Firestore non sono UUID) e i vecchi token non trovano più il profilo.

> Lo script richiede `firebase-admin`, presente tra le `devDependencies`. Dopo la
> migrazione puoi rimuoverlo con `npm uninstall -D firebase-admin`; il backend non lo usa
> a runtime.
>
> La migrazione **non scarica i file** di Firebase Storage: se il template del ticket o la
> promo contengono immagini su `storage.googleapis.com`, ricaricale con
> `POST /ticket/promo-image` (finiscono in `uploads/`) e aggiorna il template prima di
> spegnere Firebase.

## Struttura del repository

```
src/
  index.ts              avvio Express, Helmet/CORS/rate limit, Socket.IO autenticato, scheduler
  config.ts             validazione env (JWT, CORS, trust proxy, realtime)
  db.ts                 pool SQL Server, query parametrizzate, transazioni
  realtime.ts           polling SQL e payload per ruolo
  medistudio-sync.ts    sync agenda e medici attivi da Medistudio (PresenzeMedici + fallback)
  day-rollover.ts       chiusura giornata: medici/visite alle 19:50, pulizia completati alle 20:15
  whatsapp-scheduler.ts invio automatico recensioni 10 min dopo il completamento (08:00-20:15)
  middleware/
    rateLimit.ts        limiter login, API e WhatsApp
  lib/
    dates.ts            conversioni datetime2 locale / UTC, UUID, data odierna
    rows.ts             mapper righe SQL → contratto API
    sanitize.ts         sanitizzazione HTML/testo del ticket
    uploads.ts          cartella upload e URL pubblico
    whatsapp-sender.ts  messaggio WhatsApp e tracciamento (manuale e automatico)
    urls.ts             allowlist landing e immagini HTTPS
  routes/
    auth.ts             login, me, middleware token e ruoli
    patients.ts         pazienti, chiamata, arrivo, archiviazione, import massivo
    doctors.ts          medici attivi e elenco nomi disponibili
    ticket.ts           template ticket e upload immagine promozionale
    whatsapp.ts         invio messaggi e stato OpenWA
    marketing.ts        redirect di tracking e statistiche
    ping.ts             health check
scripts/
  seed-admin.js         crea/aggiorna un utente in dbo.admins
  medistudio-preview.js anteprima read-only dell'agenda Medistudio
  migrate-firestore.js  migrazione una tantum Firestore -> AllMedDB (dry-run/apply)
  migrate-fase0.js      migrazione Fase 0 (annullato, medistudio_event, contatori sync)
  migrate-fase1.js      migrazione Fase 1 (source, completed_at, whatsapp_sent_at/attempts, override medici)
dist/                   output di `tsc`, versionato (usato dal deploy)
uploads/                immagini ticket (runtime, ignorata da git)
.env.example            tutte le variabili, senza segreti
tsconfig.json
```

## File Firebase legacy

`firebase.json`, `firestore.rules`, `storage.rules` e `.firebaserc` restano nel repository
solo come riferimento storico: il backend non li usa più. `firebase-key.json` e
`src/firebase-key.json` sono credenziali e restano in `.gitignore`: non vanno committate
né rimosse senza aver prima verificato che non servano ad altri servizi.
