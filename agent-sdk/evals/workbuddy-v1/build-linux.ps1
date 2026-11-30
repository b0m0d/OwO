#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$OutputRoot,
    [string]$DockerCliPath,
    [switch]$CheckOnly,
    [switch]$LowMemory
)

$ErrorActionPreference = 'Stop'
$sdk = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if (-not $OutputRoot) {
    $workspace = (Resolve-Path -LiteralPath (Join-Path $sdk '..\..\..')).Path
    $OutputRoot = Join-Path $workspace 'artifacts\agent-evals\workbuddy-v1-linux'
}
. (Join-Path $sdk 'scripts\ci-shared.ps1')

if ($DockerCliPath) {
    $docker = (Resolve-Path -LiteralPath $DockerCliPath).Path
} else {
    $docker = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin\docker.exe'
    if (-not (Test-Path -LiteralPath $docker -PathType Leaf)) {
        $dockerCommand = Get-Command docker.exe -ErrorAction SilentlyContinue
        if (-not $dockerCommand) { throw 'Docker CLI not found. Open Docker Desktop in your Windows session and retry.' }
        $docker = $dockerCommand.Source
    }
}

$engine = & $docker --context desktop-linux version --format '{{.Server.Os}}/{{.Server.Arch}}'
$engineExit = $LASTEXITCODE
if ($engineExit -ne 0) {
    Write-Warning 'Open Docker Desktop and run this script from your regular Windows PowerShell.'
    exit $engineExit
}
if ($engine -ne 'linux/amd64') {
    throw "Expected linux/amd64, got $engine"
}

Write-Host "Docker engine: $engine"
$source = Get-CiGitIdentity -RepoRoot $sdk
if ($source.commit -notmatch '^[a-f0-9]{40}$') { throw 'Unable to read OwO source commit' }
Write-Host "OwO source: $($source.commit) dirty=$($source.dirty)"
$null = New-Item -ItemType Directory -Force -Path $OutputRoot
$OutputRoot = (Resolve-Path -LiteralPath $OutputRoot).Path
function Get-OwoBuildImage {
    param([string]$Image, [string]$LogName)

    # A missing tag yields an empty successful list, including in PowerShell 5.1.
    $lookupLog = Join-Path $buildDirectory "${LogName}-lookup.log"
    $lookupArgs = @(
        '--context', 'desktop-linux', 'image', 'ls', '--filter', "reference=$Image",
        '--no-trunc', '--format', '{{.ID}}'
    )
    Invoke-CiLoggedCommand -Exe $docker -Arguments $lookupArgs -Cwd $sdk -LogFile $lookupLog -Label "$LogName-lookup"
    $lookupExit = $LASTEXITCODE
    if ($lookupExit -ne 0) {
        Write-Warning "Image lookup failed with exit $lookupExit. See $lookupLog"
        return $lookupExit
    }
    if (Select-String -LiteralPath $lookupLog -Pattern '^(sha256:)?[0-9a-f]{64}$' -Quiet) { return 0 }

    $transient = 'unexpected EOF|connection reset|TLS handshake timeout|i/o timeout|context deadline exceeded'
    $pullArgs = @('--context', 'desktop-linux', 'pull', '--platform', 'linux/amd64', $Image)
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $pullLog = Join-Path $buildDirectory "${LogName}-${attempt}.log"
        Invoke-CiLoggedCommand -Exe $docker -Arguments $pullArgs -Cwd $sdk -LogFile $pullLog -Label $LogName
        $code = $LASTEXITCODE
        if ($code -eq 0) { return 0 }
        $retryable = (Test-Path -LiteralPath $pullLog) -and
            (Select-String -LiteralPath $pullLog -Pattern $transient -Quiet)
        if (-not $retryable -or $attempt -eq 3) {
            Write-Warning "Image pull failed with exit $code. See $pullLog"
            return $code
        }
        Write-Host "Image download interrupted. Retrying $Image (attempt $($attempt + 1) of 3)."
        Start-Sleep -Seconds (5 * $attempt)
    }
}

$summary = $null
$previousMinFree = $env:OWO_CI_MIN_FREE_GB
$previousMaxUsed = $env:OWO_CI_MAX_USED_PERCENT
if ($LowMemory) {
    $env:OWO_CI_MIN_FREE_GB = '4'
    $env:OWO_CI_MAX_USED_PERCENT = '90'
}

try {
    $null = Assert-CiDiskGate -Mode strict -Path $OutputRoot -Context 'OwO Linux CLI'
    if ($CheckOnly) {
        $null = Assert-CiMemoryGate -Context 'OwO Linux CLI'
        Write-Host "Preflight passed. Build output: $OutputRoot"
        exit 0
    }

    $null = Assert-CiBuildIdle -WaitSec 0 -Context 'OwO Linux CLI'
    $startMemory = Assert-CiMemoryGate -Context 'OwO Linux CLI'
    $buildStamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $container = 'owo-workbuddy-build-' + $buildStamp + '-' + $PID
    $buildDirectory = Join-Path $OutputRoot ($buildStamp + '-' + $PID)
    $null = New-Item -ItemType Directory -Path $buildDirectory
    $buildLog = Join-Path $buildDirectory 'build.log'
    $verifyLog = Join-Path $buildDirectory 'verify.log'
    # Trixie provides the glibc and libstdc++ used by the locked ONNX Runtime.
    $builderImage = 'rust:1.97.1-trixie'
    $taskBaseImage = 'python:3.12-slim'
    $summary = [ordered]@{
        status = 'incomplete'
        exit_code = 1
        source = $source
        builder_image = $builderImage
        memory_gate = $startMemory.gate
        available_gb_at_start = $startMemory.free_gb
        used_percent_at_start = $startMemory.used_percent
        cargo_jobs = 1
        build_log = $buildLog
        verify_log = $verifyLog
    }
    $pullExit = Get-OwoBuildImage -Image $builderImage -LogName 'builder-pull'
    if ($pullExit -ne 0) {
        $summary.status = 'builder_image_pull_failed'
        $summary.exit_code = $pullExit
        exit $pullExit
    }
    $null = Assert-CiMemoryGate -Context 'OwO Linux CLI after image pull'
    Write-Host "Build log: $buildLog"
    $buildArgs = @(
        '--context', 'desktop-linux', 'run', '--rm', '--pull', 'never', '--name', $container,
        '--platform', 'linux/amd64',
        '--env', "OWO_EVAL_SOURCE_COMMIT=$($source.commit)",
        '--env', "OWO_EVAL_SOURCE_DIRTY=$($source.dirty)",
        '--mount', "type=bind,source=$sdk,target=/sdk,readonly",
        '--mount', "type=bind,source=$OutputRoot,target=/output",
        '--mount', "type=bind,source=$buildDirectory,target=/result",
        $builderImage, 'bash', '/sdk/evals/workbuddy-v1/build-linux.sh'
    )
    try {
        Invoke-CiLoggedCommand -Exe $docker -Arguments $buildArgs -Cwd $sdk -MemoryGuard -LogFile $buildLog -Label 'owo-linux-build'
        $buildExit = $LASTEXITCODE
        if ($buildExit -ne 0) {
            $summary.status = if ($script:ciLastCommandResourceLimited) { 'resource_limited' } else { 'build_failed' }
            $summary.exit_code = $buildExit
        }
    } finally {
        # Stop only this build if the Windows-side memory guard interrupted docker.exe.
        $running = & $docker --context desktop-linux container ls --filter "name=^/$container$" --format '{{.Names}}'
        if ($LASTEXITCODE -eq 0 -and $running -eq $container) {
            & $docker --context desktop-linux container stop --time 10 $container | Out-Null
        }
    }
    if ($buildExit -ne 0) {
        Write-Warning "Linux CLI build failed with exit $buildExit. See $buildLog"
        exit $buildExit
    }

    $binary = Join-Path $buildDirectory 'owo-agent'
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw 'Linux build did not export owo-agent' }
    $sourceAfter = Get-CiGitIdentity -RepoRoot $sdk
    if ($sourceAfter.commit -ne $source.commit -or $sourceAfter.dirty -ne $source.dirty) {
        throw 'The Git source identity changed during the build. Re-run on a stable worktree.'
    }

    $pullExit = Get-OwoBuildImage -Image $taskBaseImage -LogName 'runtime-pull'
    if ($pullExit -ne 0) {
        $summary.status = 'runtime_image_pull_failed'
        $summary.exit_code = $pullExit
        exit $pullExit
    }
    $verifyArgs = @(
        '--context', 'desktop-linux', 'run', '--rm', '--pull', 'never', '--network', 'none', '--platform', 'linux/amd64',
        '--mount', "type=bind,source=$buildDirectory,target=/result,readonly",
        '--entrypoint', '/result/owo-agent', $taskBaseImage, '--version'
    )
    Invoke-CiLoggedCommand -Exe $docker -Arguments $verifyArgs -Cwd $sdk -LogFile $verifyLog -Label 'owo-linux-runtime'
    $verifyExit = $LASTEXITCODE
    if ($verifyExit -ne 0) {
        $summary.status = 'runtime_check_failed'
        $summary.exit_code = $verifyExit
        Write-Warning "CLI could not start in the benchmark base image. See $verifyLog"
        exit $verifyExit
    }
    $summary.status = 'verified_linux_cli'
    $summary.exit_code = 0
    $summary.binary = $binary
    $summary.binary_sha256 = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "Verified Linux CLI: $binary"
    Write-Host "SHA256: $($summary.binary_sha256)"
    Write-Host "Runtime log: $verifyLog"
    exit 0
} finally {
    if ($LowMemory) {
        $env:OWO_CI_MIN_FREE_GB = $previousMinFree
        $env:OWO_CI_MAX_USED_PERCENT = $previousMaxUsed
    }
    if ($null -ne $summary) {
        $summary.guard_events = @($script:ciResourceEvents | Where-Object { $_ })
        $summaryPath = Join-Path $buildDirectory 'summary.json'
        try {
            [System.IO.File]::WriteAllText($summaryPath, ($summary | ConvertTo-Json -Depth 5))
            Write-Host "Build summary: $summaryPath"
        } catch {
            Write-Warning "Could not write build summary: $($_.Exception.Message)"
        }
    }
}
