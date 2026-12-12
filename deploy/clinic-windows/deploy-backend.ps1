<#
    AllMed - deploy automatico del backend sul PC della clinica.

    Va eseguito come servizio NSSM "AllMedDeploy". Ogni 2 minuti controlla
    origin/main del repository; se il commit e diverso da quello gia
    distribuito, aggiorna C:\AllMed\backend e riavvia AllMedBackend e
    AllMedSync. Se dopo il riavvio il backend non risponde, ripristina la
    versione precedente. Se il commit non cambia i file distribuiti (solo
    documentazione o script di sviluppo) non riavvia nulla: aggiorna solo
    l'etichetta del commit.

    Il repository viene clonato in C:\AllMed\deploy\repo e serve solo come
    sorgente: .env, node_modules e uploads restano in C:\AllMed\backend e
    non vengono mai toccati (tranne node_modules quando cambia il lock).

    Uso manuale (un solo controllo, senza loop):
        powershell -ExecutionPolicy Bypass -File deploy-backend.ps1 -Once
#>
param([switch]$Once)

$ErrorActionPreference = 'Stop'

# --- Percorsi -------------------------------------------------------------
$RootDir     = 'C:\AllMed'
$RepoDir     = Join-Path $RootDir 'deploy\repo'
$BackendDir  = Join-Path $RootDir 'backend'
$StagingDir  = Join-Path $RootDir 'deploy\staging'
$PreviousDir = Join-Path $RootDir 'deploy\previous'
$LogFile     = Join-Path $RootDir 'logs\deploy.log'
$StateFile   = Join-Path $RootDir 'deploy\last-sha.txt'
$FailedFile  = Join-Path $RootDir 'deploy\failed-sha.txt'

$Git         = 'C:\Program Files\Git\cmd\git.exe'
$Npm         = 'C:\Program Files\nodejs\npm.cmd'
$HealthUrl   = 'http://127.0.0.1:5050/ping/health'
$Services    = @('AllMedBackend', 'AllMedSync')
$IntervalSec = 120

$AppDirs  = @('dist', 'assets', 'scripts')
$AppFiles = @('package.json', 'package-lock.json', '.env.example')

# --- Utility --------------------------------------------------------------
function Write-Log {
    param([string]$Message)
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    Write-Output $line
}

function Invoke-Git {
    param([string[]]$Arguments)
    # safe.directory evita il rifiuto "dubious ownership" quando il servizio
    # gira come LocalSystem su un clone creato da un altro utente.
    $output = & $Git -c "safe.directory=$RepoDir" -C $RepoDir @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "git $($Arguments -join ' ') fallito: $output"
    }
    return ($output | Out-String).Trim()
}

function Test-Health {
    param([int]$Attempts = 30, [int]$DelayMs = 2000)
    for ($i = 0; $i -lt $Attempts; $i++) {
        try {
            $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 5
            if ($r.StatusCode -eq 200) { return $true }
        } catch { }
        Start-Sleep -Milliseconds $DelayMs
    }
    return $false
}

function Stop-AllMedServices {
    foreach ($name in $Services) {
        $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -ne 'Stopped') {
            Stop-Service -Name $name -Force
            (Get-Service -Name $name).WaitForStatus('Stopped', '00:00:30')
        }
    }
}

function Start-AllMedServices {
    foreach ($name in $Services) {
        Start-Service -Name $name
    }
}

# Copia dist/assets/scripts e i file di configurazione. Le cartelle vengono
# preparate con un nome temporaneo e poi rinominate, per ridurre la finestra
# in cui il backend ha file incompleti.
function Copy-AppFiles {
    param([string]$From, [string]$To)

    foreach ($dir in $AppDirs) {
        $src = Join-Path $From $dir
        if (-not (Test-Path $src)) { continue }
        $dst = Join-Path $To $dir
        $new = "$dst.new"
        if (Test-Path $new) { Remove-Item $new -Recurse -Force }
        Copy-Item $src $new -Recurse -Force
        if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
        Move-Item $new $dst
    }

    foreach ($file in $AppFiles) {
        $src = Join-Path $From $file
        if (Test-Path $src) {
            Copy-Item $src (Join-Path $To $file) -Force
        }
    }
}

function Set-Stamp {
    param([string]$Path, [string]$Sha)
    Set-Content -Path $Path -Value $Sha -Encoding ASCII
}

# Impronta dei soli file che vengono distribuiti: serve a capire se un commit
# cambia davvero qualcosa sul backend o tocca solo docs/script di sviluppo.
function Get-AppHash {
    param([string]$Root)
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($dir in $AppDirs) {
        $base = Join-Path $Root $dir
        if (-not (Test-Path $base)) { continue }
        Get-ChildItem $base -Recurse -File | ForEach-Object {
            $rel = $_.FullName.Substring($Root.Length + 1).Replace('\', '/')
            $lines.Add("$rel|$((Get-FileHash $_.FullName -Algorithm SHA256).Hash)")
        }
    }
    foreach ($file in $AppFiles) {
        $path = Join-Path $Root $file
        if (Test-Path $path) {
            $lines.Add("$file|$((Get-FileHash $path -Algorithm SHA256).Hash)")
        }
    }
    $sorted = ($lines | Sort-Object) -join "`n"
    $bytes = [Text.Encoding]::UTF8.GetBytes($sorted)
    $sha = [Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
    return ([BitConverter]::ToString($sha)).Replace('-', '')
}

function Get-Stamp {
    param([string]$Path)
    if (Test-Path $Path) { return (Get-Content $Path -Raw).Trim() }
    return ''
}

# --- Un ciclo di controllo -------------------------------------------------
function Invoke-DeployCheck {
    if (-not (Test-Path (Join-Path $RepoDir '.git'))) {
        Write-Log "[DEPLOY] repository assente in $RepoDir"
        return
    }

    $null = Invoke-Git @('fetch', '--quiet', 'origin', 'main')
    $remote = Invoke-Git @('rev-parse', 'origin/main')

    $deployed = Get-Stamp $StateFile
    $failed = Get-Stamp $FailedFile

    if ($remote -eq $deployed) { return }
    if ($remote -eq $failed) { return }

    Write-Log "[DEPLOY] nuovo commit $remote"

    $null = Invoke-Git @('reset', '--hard', $remote)

    $repoLock = Join-Path $RepoDir 'package-lock.json'
    $backendLock = Join-Path $BackendDir 'package-lock.json'
    $repoLockHash = (Get-FileHash $repoLock -Algorithm SHA256).Hash
    $backendLockHash = if (Test-Path $backendLock) {
        (Get-FileHash $backendLock -Algorithm SHA256).Hash
    } else { '' }
    $depsChanged = $repoLockHash -ne $backendLockHash

    # Staging: prepara i file e, se serve, le dipendenze senza toccare il
    # backend ancora in funzione.
    if (Test-Path $StagingDir) { Remove-Item $StagingDir -Recurse -Force }
    New-Item -ItemType Directory -Path $StagingDir -Force | Out-Null
    Copy-AppFiles $RepoDir $StagingDir

    # Se i file da distribuire sono identici a quelli gia in produzione (tipico
    # di un commit di sola documentazione o script), si aggiorna soltanto
    # l'etichetta del commit senza fermare i servizi.
    $stagedHash = Get-AppHash $StagingDir
    $currentHash = Get-AppHash $BackendDir
    if ($stagedHash -eq $currentHash) {
        Set-Stamp $StateFile $remote
        if (Test-Path $FailedFile) { Remove-Item $FailedFile -Force }
        Write-Log "[DEPLOY] $remote non cambia i file distribuiti: nessun riavvio"
        return
    }
    Write-Log "[DEPLOY] file distribuiti cambiati: $($currentHash.Substring(0, 12)) -> $($stagedHash.Substring(0, 12))"

    $stageNode = Join-Path $StagingDir 'node-deps'
    if ($depsChanged) {
        Write-Log '[DEPLOY] package-lock cambiato: npm ci in staging'
        New-Item -ItemType Directory -Path $stageNode -Force | Out-Null
        Copy-Item (Join-Path $RepoDir 'package.json') $stageNode -Force
        Copy-Item $repoLock $stageNode -Force
        $npmOut = & $Npm ci --omit=dev --no-audit --no-fund --prefix $stageNode 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "npm ci fallito: $($npmOut | Out-String)"
        }
    }

    # Backup della versione attuale.
    if (Test-Path $PreviousDir) { Remove-Item $PreviousDir -Recurse -Force }
    New-Item -ItemType Directory -Path $PreviousDir -Force | Out-Null
    Copy-AppFiles $BackendDir $PreviousDir

    Stop-AllMedServices
    try {
        if ($depsChanged) {
            $currentModules = Join-Path $BackendDir 'node_modules'
            if (Test-Path $currentModules) {
                Move-Item $currentModules (Join-Path $PreviousDir 'node_modules')
            }
            Move-Item (Join-Path $stageNode 'node_modules') (Join-Path $BackendDir 'node_modules')
        }

        Copy-AppFiles $StagingDir $BackendDir
    } finally {
        Start-AllMedServices
    }

    if (Test-Health) {
        Set-Stamp $StateFile $remote
        if (Test-Path $FailedFile) { Remove-Item $FailedFile -Force }
        $oldModules = Join-Path $PreviousDir 'node_modules'
        if (Test-Path $oldModules) { Remove-Item $oldModules -Recurse -Force }
        Write-Log "[DEPLOY] OK $remote (servizi riavviati, health 200)"
        return
    }

    Write-Log '[DEPLOY] health check fallito: ripristino la versione precedente'
    Stop-AllMedServices
    try {
        Copy-AppFiles $PreviousDir $BackendDir
        $oldModules = Join-Path $PreviousDir 'node_modules'
        if (Test-Path $oldModules) {
            $currentModules = Join-Path $BackendDir 'node_modules'
            if (Test-Path $currentModules) { Remove-Item $currentModules -Recurse -Force }
            Move-Item $oldModules $currentModules
        }
    } finally {
        Start-AllMedServices
    }

    if (Test-Health) {
        Write-Log "[DEPLOY] rollback completato, il backend e tornato al commit precedente"
    } else {
        Write-Log '[DEPLOY] ATTENZIONE: il backend non risponde nemmeno dopo il rollback'
    }
    Set-Stamp $FailedFile $remote
}

# --- Avvio -----------------------------------------------------------------
New-Item -ItemType Directory -Path (Split-Path $LogFile) -Force | Out-Null

if ($Once) {
    Invoke-DeployCheck
    exit 0
}

Write-Log "[DEPLOY] avvio: controllo origin/main ogni $IntervalSec s"
while ($true) {
    try {
        Invoke-DeployCheck
    } catch {
        Write-Log "[DEPLOY] errore: $($_.Exception.Message)"
    }
    Start-Sleep -Seconds $IntervalSec
}
