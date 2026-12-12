# Deploy automatico sul PC della clinica

Il PC della clinica (`desk`) non è raggiungibile dall'esterno: la Funnel pubblica
solo la porta 10000 del backend. Per questo il rilascio è **pull**, non push.

Un servizio NSSM chiamato `AllMedDeploy` esegue `deploy-backend.ps1` in loop:
ogni 2 minuti controlla `origin/main` e, se il commit è cambiato, aggiorna
`C:\AllMed\backend` e riavvia `AllMedBackend` e `AllMedSync`. Se il commit non
cambia i file distribuiti (ad esempio tocca solo la documentazione) non c'è
nessun riavvio: viene aggiornata solo l'etichetta del commit.

```
push su main
   └─> AllMedDeploy (ogni 2 min) ─> git fetch/reset del clone
        └─> confronto dei file distribuiti con quelli in produzione
             ├─> identici: aggiorna last-sha, nessun riavvio
             └─> diversi:
                  └─> copia dist/assets/scripts e package*.json
                       └─> se cambia package-lock.json: npm ci --omit=dev
                            └─> restart servizi + health check
                                 └─> se il health fallisce: rollback automatico
```

## Cosa resta intatto

Il deploy tocca solo i file versionati. **Non** tocca:

- `C:\AllMed\backend\.env`
- `C:\AllMed\uploads` (avatar, allegati)
- il database `AllMedDB`

Se `package-lock.json` cambia, `node_modules` viene ricostruito in una cartella
temporanea e scambiato solo a servizi fermi; la versione precedente resta in
`C:\AllMed\deploy\previous` finché il health check non passa.

## Setup (una volta sola)

```powershell
mkdir C:\AllMed\deploy
cd C:\AllMed\deploy
git clone https://github.com/allmedfisio/allmed-backend.git repo

# allineare il segnalibro al commit già distribuito
git -C C:\AllMed\deploy\repo rev-parse origin/main > C:\AllMed\deploy\last-sha.txt

# script
copy deploy-backend.ps1 C:\AllMed\deploy\
```

Servizio (PowerShell da amministratore):

```powershell
C:\AllMed\nssm.exe install AllMedDeploy "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" `
  "-NoProfile -ExecutionPolicy Bypass -File C:\AllMed\deploy\deploy-backend.ps1"
C:\AllMed\nssm.exe set AllMedDeploy AppDirectory C:\AllMed\deploy
C:\AllMed\nssm.exe set AllMedDeploy AppStdout C:\AllMed\logs\deploy-service.log
C:\AllMed\nssm.exe set AllMedDeploy AppStderr C:\AllMed\logs\deploy-service.err.log
C:\AllMed\nssm.exe set AllMedDeploy AppRotateFiles 1
C:\AllMed\nssm.exe set AllMedDeploy Start SERVICE_AUTO_START
C:\AllMed\nssm.exe start AllMedDeploy
```

## Test

Un solo controllo, senza loop:

```powershell
powershell -ExecutionPolicy Bypass -File C:\AllMed\deploy\deploy-backend.ps1 -Once
```

Per forzare un rilascio, scrivere nell'etichetta un commit precedente e lasciar
girare il servizio (oppure usare `-Once`):

```powershell
Set-Content C:\AllMed\deploy\last-sha.txt 775fbdf
```

Se il commit forzato ha gli stessi file distribuiti di quelli già in
produzione, il controllo si limita ad aggiornare `last-sha.txt` e nel log
compare `non cambia i file distribuiti: nessun riavvio`.

## Log e stato

| File | Contenuto |
|---|---|
| `C:\AllMed\logs\deploy.log` | esito di ogni controllo e di ogni rilascio |
| `C:\AllMed\deploy\last-sha.txt` | commit attualmente distribuito |
| `C:\AllMed\deploy\failed-sha.txt` | commit che ha fallito il health (non viene ritentato) |

Se un commit fallisce il health check, la versione precedente viene ripristinata
e il commit viene scritto in `failed-sha.txt`: non viene ritentato a ogni giro.
Per riprovare, cancellare quel file dopo aver corretto il problema.

## Limiti

- Il deploy usa il `dist/` **committato**: se una modifica al backend viene
  pushat, senza ricompilare e committare `dist/`, la clinica resta sul codice
  vecchio. Prima del push serve sempre `npm run build` (o `npm run build` +
  `git add dist`).
- Lo script stesso non si aggiorna da solo: se cambia `deploy-backend.ps1`,
  va ricopiato a mano sul PC della clinica **e va riavviato il servizio**
  (`Restart-Service AllMedDeploy`), altrimenti il processo continua a
  eseguire la copia vecchia già caricata in memoria.
- Il controllo passa da GitHub: se la clinica non ha rete, il deploy slitta al
  primo controllo utile. Il backend continua a funzionare.
