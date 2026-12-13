<#
    AllMed - verifica di ripristino di un backup di AllMedDB.

    Ripristina il file indicato in un database temporaneo
    (AllMedDB_restoretest), esegue DBCC CHECKDB e confronta, a titolo
    informativo, il numero di righe con il database di produzione (il
    backup e un'istantanea, quindi le differenze sono normali). Alla fine
    elimina il database temporaneo.

    Serve un login con permesso CREATE DATABASE (dbcreator o sysadmin):
    usare sa da un PC che raggiunge il SQL Server. Il file di backup e
    letto dal servizio SQL, quindi il percorso deve essere raggiungibile
    dal server, non da chi lancia lo script.

    Esempio (con un tunnel SSH verso il PC clinica):
        $cred = Import-Clixml C:\Users\elect\.allmed\sql-sa.credential.xml
        .\verify-restore.ps1 -Server '127.0.0.1,15050' -Credential $cred `
            -BackupFile '\\192.168.20.72\AllMedBackup$\db\AllMedDB_FULL_....bak'
#>
param(
    [Parameter(Mandatory)][string]$Server,
    [Parameter(Mandatory)][System.Management.Automation.PSCredential]$Credential,
    [Parameter(Mandatory)][string]$BackupFile,
    [string]$Database = 'AllMedDB_restoretest',
    [string]$ProductionDatabase = 'AllMedDB'
)

$ErrorActionPreference = 'Stop'
$exit = 0

function Write-Step {
    param([string]$Message)
    Write-Output ('[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $Message)
}

function Invoke-Sql {
    param($Connection, [string]$Sql, [int]$Timeout = 1800)
    $cmd = $Connection.CreateCommand()
    $cmd.CommandText = $Sql
    $cmd.CommandTimeout = $Timeout
    $null = $cmd.ExecuteNonQuery()
}

function Get-Table {
    param($Connection, [string]$Sql)
    $cmd = $Connection.CreateCommand()
    $cmd.CommandText = $Sql
    $cmd.CommandTimeout = 120
    $table = New-Object System.Data.DataTable
    $adapter = New-Object System.Data.SqlClient.SqlDataAdapter $cmd
    $null = $adapter.Fill($table)
    Write-Output -NoEnumerate $table
}

$pwd = $Credential.GetNetworkCredential().Password
$connStr = "Server=$Server;Database=master;User ID=$($Credential.UserName);Password=$pwd;Encrypt=True;TrustServerCertificate=True;Connect Timeout=15"

$conn = New-Object System.Data.SqlClient.SqlConnection $connStr
$conn.Open()
Write-Step "connesso a $Server"

$db = "[$Database]"
try {
    # Riparte sempre da zero.
    Invoke-Sql $conn "IF DB_ID(N'$Database') IS NOT NULL BEGIN ALTER DATABASE $db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE $db; END"

    Write-Step "RESTORE VERIFYONLY: $BackupFile"
    Invoke-Sql $conn "RESTORE VERIFYONLY FROM DISK = N'$BackupFile' WITH CHECKSUM"
    Write-Step 'VERIFYONLY ok'

    $files = Get-Table $conn "RESTORE FILELISTONLY FROM DISK = N'$BackupFile'"
    $dataLogical = ($files.Rows | Where-Object { $_['Type'] -eq 'D' } | Select-Object -First 1)['LogicalName']
    $logLogical  = ($files.Rows | Where-Object { $_['Type'] -eq 'L' } | Select-Object -First 1)['LogicalName']
    if (-not $dataLogical -or -not $logLogical) { throw 'file logici non trovati nel backup' }

    $dataPath = ((Get-Table $conn "SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(500)) AS p").Rows[0])['p']
    if (-not $dataPath) { throw 'percorso dati di default non disponibile' }
    $mdf = Join-Path $dataPath "$Database.mdf"
    $ldf = Join-Path $dataPath "$Database`_log.ldf"

    Write-Step "RESTORE DATABASE -> $db ($mdf)"
    Invoke-Sql $conn "RESTORE DATABASE $db FROM DISK = N'$BackupFile' WITH MOVE N'$dataLogical' TO N'$mdf', MOVE N'$logLogical' TO N'$ldf', RECOVERY"
    Write-Step 'RESTORE DATABASE ok'

    Write-Step 'DBCC CHECKDB sul database ripristinato'
    Invoke-Sql $conn "DBCC CHECKDB($db) WITH NO_INFOMSGS"
    Write-Step 'DBCC CHECKDB ok'

    $tables = Get-Table $conn "SELECT name FROM [$ProductionDatabase].sys.tables WHERE is_ms_shipped = 0 ORDER BY name"
    $missing = 0
    $diff = 0
    foreach ($row in $tables.Rows) {
        $t = ([string]$row['name']).Replace(']', ']]')
        $prod = (Get-Table $conn "SELECT COUNT_BIG(*) AS n FROM [$ProductionDatabase].[dbo].[$t]").Rows[0]['n']
        try {
            $rest = (Get-Table $conn "SELECT COUNT_BIG(*) AS n FROM $db.[dbo].[$t]").Rows[0]['n']
        } catch {
            Write-Step ("  MANCANTE nel ripristino: {0}" -f $row['name'])
            $missing++
            continue
        }
        if ([int64]$prod -ne [int64]$rest) {
            Write-Step ("  differenza {0}: produzione {1}, ripristino {2}" -f $row['name'], $prod, $rest)
            $diff++
        }
    }
    Write-Step ("tabelle confrontate: {0}, mancanti: {1}, differenze di conteggio: {2}" -f $tables.Rows.Count, $missing, $diff)
    if ($diff -gt 0) {
        Write-Step "le differenze di conteggio sono attese: il backup e un'istantanea, la produzione puo essere cambiata dopo"
    }
    if ($missing -gt 0) { $exit = 1 }
} catch {
    Write-Step "ERRORE: $($_.Exception.Message)"
    $exit = 1
} finally {
    try {
        Invoke-Sql $conn "IF DB_ID(N'$Database') IS NOT NULL BEGIN ALTER DATABASE $db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE $db; END"
        Write-Step 'database temporaneo eliminato'
    } catch {
        Write-Step "ATTENZIONE: eliminazione del database temporaneo fallita: $($_.Exception.Message)"
        $exit = 1
    }
    $conn.Close()
}

if ($exit -eq 0) { Write-Step 'VERIFICA SUPERATA' } else { Write-Step 'VERIFICA FALLITA' }
exit $exit
