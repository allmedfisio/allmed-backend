<#
    AllMed - backup automatico di AllMedDB e della cartella uploads.

    Eseguito dall'attivita pianificata "AllMedBackup" (SYSTEM) ogni giorno
    alle 21:00. Il database viene salvato via SMB nella share
    \\<ip-del-pc>\AllMedBackup$\db, gli uploads in un archivio zip sotto
    \\<ip-del-pc>\AllMedBackup$\uploads. Il backup vive quindi sul PC della
    clinica, non sul disco del server SQL.

    Rotazione gestita qui: 30 backup giornalieri e 12 mensili per il
    database, 30 e 12 per gli uploads. I backup del vendor (stMedicoDB)
    non vengono mai toccati.

    Uso manuale (un solo giro):
        powershell -ExecutionPolicy Bypass -File backup-allmed.ps1
#>
param(
    [string]$BackupRoot = 'C:\Backup\AllMed',
    [string]$EnvFile    = 'C:\AllMed\backend\.env',
    [string]$LogFile    = 'C:\AllMed\logs\backup.log',
    [string]$UploadsDir = 'C:\AllMed\uploads',
    [int]$KeepDaily     = 30,
    [int]$KeepMonthly   = 12
)

$ErrorActionPreference = 'Stop'
$ShareName = 'AllMedBackup$'
$exit = 0

function Write-Log {
    param([string]$Message)
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    Write-Output $line
}

function Get-EnvConfig {
    $cfg = @{}
    Get-Content $EnvFile | ForEach-Object {
        if ($_ -match '^\s*([^#=]+)=(.*)$') {
            $cfg[$matches[1].Trim()] = $matches[2].Trim()
        }
    }
    return $cfg
}

function Open-SqlConnection {
    param([hashtable]$Config)
    $connStr = "Server=$($Config['DB_SERVER']),$($Config['DB_PORT']);Database=$($Config['DB_NAME']);User ID=$($Config['DB_USER']);Password=$($Config['DB_PASSWORD']);Encrypt=$($Config['DB_ENCRYPT']);TrustServerCertificate=$($Config['DB_TRUST_CERT']);Connect Timeout=15"
    $conn = New-Object System.Data.SqlClient.SqlConnection $connStr
    $conn.Open()
    return $conn
}

function Invoke-SqlNonQuery {
    param($Connection, [string]$Sql, [int]$Timeout = 600)
    $cmd = $Connection.CreateCommand()
    $cmd.CommandText = $Sql
    $cmd.CommandTimeout = $Timeout
    $null = $cmd.ExecuteNonQuery()
}

# --- Preparazione -----------------------------------------------------------
New-Item -ItemType Directory -Path $BackupRoot, (Join-Path $BackupRoot 'db'), (Join-Path $BackupRoot 'uploads') -Force | Out-Null
$logDir = Split-Path $LogFile
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 1MB)) {
    Move-Item $LogFile "$LogFile.old" -Force
}

$dbDir = Join-Path $BackupRoot 'db'
$upDir = Join-Path $BackupRoot 'uploads'

Write-Log '[BACKUP] avvio'

if (-not (Get-SmbShare -Name $ShareName -ErrorAction SilentlyContinue)) {
    Write-Log "[BACKUP] ERRORE: share $ShareName assente (vedi backup.md per il setup)"
    exit 1
}

# --- Database ---------------------------------------------------------------
$conn = $null
try {
    $cfg = Get-EnvConfig
    $ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
        Where-Object { $_.IPAddress -like '192.168.20.*' } |
        Select-Object -First 1).IPAddress
    if (-not $ip) { throw 'nessun indirizzo di rete 192.168.20.x trovato' }

    $stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
    $name = "AllMedDB_FULL_$stamp.bak"
    $unc = "\\$ip\$ShareName\db\$name"
    $conn = Open-SqlConnection $cfg

    Write-Log "[BACKUP] database $($cfg['DB_NAME']) -> $unc"
    Invoke-SqlNonQuery $conn "BACKUP DATABASE [$($cfg['DB_NAME'])] TO DISK = N'$unc' WITH INIT, CHECKSUM, NAME = N'AllMedDB full $stamp', STATS = 25"

    $local = Join-Path $dbDir $name
    if (-not (Test-Path $local)) { throw "file di backup non trovato: $local" }
    $len = (Get-Item $local).Length
    if ($len -le 0) { throw "file di backup vuoto: $local" }
    Write-Log ("[BACKUP] database ok: {0} ({1:N1} MB)" -f $name, ($len / 1MB))

    $old = Get-ChildItem $dbDir -Filter 'AllMedDB_FULL_*.bak' |
        Sort-Object LastWriteTime -Descending |
        Select-Object -Skip $KeepDaily
    foreach ($f in $old) {
        Remove-Item $f.FullName -Force
        Write-Log "[BACKUP] rimosso backup vecchio: $($f.Name)"
    }

    $monthly = Join-Path $dbDir ("AllMedDB_MONTH_{0}.bak" -f (Get-Date -Format 'yyyy-MM'))
    if (-not (Test-Path $monthly)) {
        Copy-Item $local $monthly -Force
        Write-Log "[BACKUP] copia mensile database: $(Split-Path $monthly -Leaf)"
        $oldM = Get-ChildItem $dbDir -Filter 'AllMedDB_MONTH_*.bak' |
            Sort-Object Name -Descending |
            Select-Object -Skip $KeepMonthly
        foreach ($f in $oldM) {
            Remove-Item $f.FullName -Force
            Write-Log "[BACKUP] rimosso mensile database: $($f.Name)"
        }
    }
} catch {
    Write-Log "[BACKUP] ERRORE database: $($_.Exception.Message)"
    $exit = 1
} finally {
    if ($conn) { $conn.Close() }
}

# --- Uploads ----------------------------------------------------------------
try {
    if (-not (Test-Path $UploadsDir)) { throw "cartella uploads assente: $UploadsDir" }
    $files = @(Get-ChildItem $UploadsDir -Recurse -File)
    if ($files.Count -eq 0) {
        Write-Log '[BACKUP] uploads: nessun file da salvare'
    } else {
        $stampDay = Get-Date -Format 'yyyyMMdd'
        $zip = Join-Path $upDir "uploads_$stampDay.zip"
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        if (Test-Path $zip) { Remove-Item $zip -Force }
        [System.IO.Compression.ZipFile]::CreateFromDirectory(
            $UploadsDir, $zip,
            [System.IO.Compression.CompressionLevel]::Optimal,
            $false)
        $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
        try { $entries = $archive.Entries.Count } finally { $archive.Dispose() }
        Write-Log ("[BACKUP] uploads ok: {0} file, {1} voci nello zip ({2:N1} KB)" -f $files.Count, $entries, ((Get-Item $zip).Length / 1KB))
        if ($entries -lt $files.Count) {
            Write-Log '[BACKUP] ATTENZIONE: lo zip contiene meno voci dei file presenti'
        }

        $old = Get-ChildItem $upDir -Filter 'uploads_*.zip' |
            Where-Object { $_.Name -notlike 'uploads_MONTH_*' } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -Skip $KeepDaily
        foreach ($f in $old) {
            Remove-Item $f.FullName -Force
            Write-Log "[BACKUP] rimosso uploads vecchio: $($f.Name)"
        }

        $monthly = Join-Path $upDir ("uploads_MONTH_{0}.zip" -f (Get-Date -Format 'yyyy-MM'))
        if (-not (Test-Path $monthly)) {
            Copy-Item $zip $monthly -Force
            Write-Log "[BACKUP] copia mensile uploads: $(Split-Path $monthly -Leaf)"
            $oldM = Get-ChildItem $upDir -Filter 'uploads_MONTH_*.zip' |
                Sort-Object Name -Descending |
                Select-Object -Skip $KeepMonthly
            foreach ($f in $oldM) {
                Remove-Item $f.FullName -Force
                Write-Log "[BACKUP] rimosso mensile uploads: $($f.Name)"
            }
        }
    }
} catch {
    Write-Log "[BACKUP] ERRORE uploads: $($_.Exception.Message)"
    $exit = 1
}

if ($exit -eq 0) {
    Write-Log '[BACKUP] completato'
} else {
    Write-Log '[BACKUP] terminato con errori'
}
exit $exit
