# Backup di AllMedDB e uploads

Backup automatico giornaliero del database e della cartella `uploads`, con
copia fuori dal disco del server SQL: il servizio SQL scrive direttamente su
una share del PC clinica (`desk`), tramite SMB di dominio.

```
21:00  AllMedBackup (Task Scheduler, SYSTEM)
         ├─> BACKUP DATABASE AllMedDB -> \\<desk>\AllMedBackup$\db\AllMedDB_FULL_<data>.bak
         │     (CHECKSUM, senza compressione: Express non la supporta)
         ├─> zip di C:\AllMed\uploads -> \\<desk>\AllMedBackup$\uploads\uploads_<data>.zip
         └─> rotazione: 30 giornalieri + 12 mensili per entrambi

verifica manuale periodica
         └─> verify-restore.ps1 (sa, da PC sviluppo con tunnel SSH)
               ├─> RESTORE VERIFYONLY + CHECKSUM
               ├─> RESTORE su AllMedDB_restoretest
               ├─> DBCC CHECKDB
               ├─> confronto informativo delle righe (il backup e un'istantanea)
               └─> DROP AllMedDB_restoretest
```

## Setup (una volta sola)

I comandi vanno eseguiti su `desk` come amministratore.

### Cartelle e share

Il servizio SQL gira come account virtuale: in rete si presenta con
l'account macchina `ALLMEDFISIO\MEDISTUDIO$`. La share e i permessi NTFS sono
concessi solo a quell'account.

```powershell
New-Item -ItemType Directory -Path 'C:\Backup\AllMed\db','C:\Backup\AllMed\uploads' -Force

New-SmbShare -Name 'AllMedBackup$' -Path 'C:\Backup\AllMed' `
  -ChangeAccess 'ALLMEDFISIO\MEDISTUDIO$' `
  -Description 'Backup AllMed: database e uploads'

icacls 'C:\Backup\AllMed' /grant 'ALLMEDFISIO\MEDISTUDIO$:(OI)(CI)M' /T
```

### Attivita pianificata

```powershell
$action = New-ScheduledTaskAction `
  -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
  -Argument '-NoProfile -ExecutionPolicy Bypass -File C:\AllMed\backup\backup-allmed.ps1'
$trigger = New-ScheduledTaskTrigger -Daily -At '21:00'
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
  -MultipleInstances IgnoreNew -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 10)

Register-ScheduledTask -TaskName 'AllMedBackup' -TaskPath '\AllMed\' `
  -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description 'Backup giornaliero di AllMedDB e uploads'
```

Lo script va copiato in `C:\AllMed\backup\backup-allmed.ps1`. Se cambia, basta
sovrascriverlo: l'attivita lo rilegge a ogni esecuzione.

## Esecuzione e controllo

```powershell
Start-ScheduledTask -TaskPath '\AllMed\' -TaskName 'AllMedBackup'
Get-ScheduledTaskInfo -TaskPath '\AllMed\' -TaskName 'AllMedBackup'
Get-Content C:\AllMed\logs\backup.log -Tail 20
```

Un giro manuale senza passare dall'attivita:

```powershell
powershell -ExecutionPolicy Bypass -File C:\AllMed\backup\backup-allmed.ps1
```

## File prodotti

| Percorso | Contenuto | Rotazione |
|---|---|---|
| `C:\Backup\AllMed\db\AllMedDB_FULL_<yyyyMMdd_HHmmss>.bak` | backup completo, ~9 MB | 30 giorni |
| `C:\Backup\AllMed\db\AllMedDB_MONTH_<yyyy-MM>.bak` | copia della prima esecuzione del mese | 12 mesi |
| `C:\Backup\AllMed\uploads\uploads_<yyyyMMdd>.zip` | zip della cartella uploads | 30 giorni |
| `C:\Backup\AllMed\uploads\uploads_MONTH_<yyyy-MM>.zip` | copia della prima esecuzione del mese | 12 mesi |
| `C:\AllMed\logs\backup.log` | esito di ogni giro (ruota a 1 MB) | - |

Il database e in recovery `SIMPLE`, quindi il backup completo e sufficiente.
I backup del vendor (`stMedicoDB`) restano dove sono e non vengono toccati.

## Verifica di ripristino

Serve un login con `CREATE DATABASE` (dbcreator o sysadmin): l'utente
applicativo `allmed_app` non ce l'ha. La procedura usata in produzione usa
`sa` dal PC di sviluppo con un tunnel SSH verso `desk`, perche il SQL Server
non e raggiungibile da fuori.

```powershell
# sul PC di sviluppo, in una finestra separata
ssh -N -L 127.0.0.1:15050:192.168.20.243:50484 `
    -i C:\Users\elect\.ssh\allmed_desk_ed25519 PaoloZuccaro@100.86.232.104

# nell'altra finestra
$cred = Import-Clixml C:\Users\elect\.allmed\sql-sa.credential.xml
.\verify-restore.ps1 -Server '127.0.0.1,15050' -Credential $cred `
  -BackupFile '\\192.168.20.72\AllMedBackup$\db\AllMedDB_FULL_20261213_210000.bak'
```

Lo script stampa l'esito di `VERIFYONLY`, `DBCC CHECKDB`, il confronto del
numero di righe per ogni tabella (a titolo informativo: il backup e
un'istantanea, quindi le differenze sono normali) e alla fine elimina
`AllMedDB_restoretest`.
La verifica va ripetuta periodicamente (almeno ogni mese) e dopo ogni
modifica importante allo schema.

## Limiti

- SQL Server **Express** non supporta la compressione dei backup: ogni file e
  di circa 9 MB. Con 30 giornalieri + 12 mensili l'occupazione resta sotto
  ~400 MB.
- I backup vivono sul disco C: di `desk`: sono fuori dal server SQL, ma non
  fuori dal PC clinica. Per la disaster recovery vera serve una copia
  periodica su USB/NAS esterna; la cartella `C:\Backup\AllMed` e pronta per
  essere copiata.
- Se `desk` e spento alle 21:00, l'attivita parte al primo avvio utile
  (`StartWhenAvailable`). Se la share non e raggiungibile il backup fallisce
  e l'attivita viene ritentata (2 tentativi, 10 minuti di distanza); l'errore
  resta in `backup.log`.
- La share e scrivibile solo da `ALLMEDFISIO\MEDISTUDIO$`: nessun altro
  utente o computer del dominio puo depositarvi file.
