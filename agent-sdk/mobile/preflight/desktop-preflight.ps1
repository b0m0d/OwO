#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)] [string] $BaselineInstaller,
    [Parameter(Mandatory=$true)] [string] $Output,
    [switch] $InstallSmoke
)

$ErrorActionPreference = 'Stop'
$baseline = 'd0838b5dbf81e0dc95b799ad16a8fd61b0902a9e'
$baselineSha = 'ce56ab6f66ecade389a67316794d1e75a73e8202136fdf85806e14083fcc1484'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
$sdk = Join-Path $root 'agent-sdk'
$electron = Join-Path $sdk 'desktop\electron'
$BaselineInstaller = (Resolve-Path -LiteralPath $BaselineInstaller).Path

if ($InstallSmoke -and $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'InstallSmoke is designed for an expendable GitHub-hosted Windows VM. On a local test VM, install the output explicitly.'
}
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $BaselineInstaller).Hash -ne $baselineSha) {
    throw 'The baseline installer must match the verified v0.1.6 Windows asset.'
}
& git -C $root merge-base --is-ancestor $baseline HEAD
if ($LASTEXITCODE -ne 0) { throw 'The reviewed mobile branch must include v0.1.6.' }
& git -C $root diff --quiet $baseline HEAD -- agent-sdk/Cargo.toml agent-sdk/Cargo.lock agent-sdk/crates gateway
if ($LASTEXITCODE -ne 0) { throw 'Core or gateway source changed. A new core build is required before packaging.' }
if ((& git -C $root status --porcelain --untracked-files=no) -ne $null) {
    throw 'Use a clean checkout so the candidate can be tied to a commit.'
}
$source = (& git -C $root rev-parse HEAD).Trim()
$metadata = Get-Content -Raw -LiteralPath (Join-Path $electron 'package.json') | ConvertFrom-Json
if ($metadata.version -ne '0.1.6') { throw 'The candidate script is pinned to desktop 0.1.6.' }

$sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
if (-not (Test-Path -LiteralPath $sevenZip -PathType Leaf)) {
    $sevenZip = (Get-Command 7z.exe -ErrorAction Stop).Source
}
$work = Join-Path ([System.IO.Path]::GetTempPath()) ('owo-mobile-preflight-' + [guid]::NewGuid().ToString('N'))
$nsis = Join-Path $work 'baseline-nsis'
$baselineApp = Join-Path $work 'baseline-app'
New-Item -ItemType Directory -Path $nsis, $baselineApp, $Output -Force | Out-Null
& $sevenZip x $BaselineInstaller "-o$nsis" -y -bso0 -bsp0
if ($LASTEXITCODE -ne 0) { throw 'Unable to extract the verified baseline NSIS archive.' }
$payload = @(Get-ChildItem -LiteralPath $nsis -Filter 'app-64.7z' -File -Recurse)
if ($payload.Count -ne 1) { throw 'The verified NSIS installer must contain one x64 app payload.' }
& $sevenZip x $payload[0].FullName "-o$baselineApp" -y -bso0 -bsp0
if ($LASTEXITCODE -ne 0) { throw 'Unable to extract the baseline app payload.' }

$resources = Join-Path $baselineApp 'resources'
$binaries = Join-Path $electron 'binaries'
$rg = Join-Path $sdk 'tools\rg'
New-Item -ItemType Directory -Path $binaries,$rg -Force | Out-Null
$components = [ordered]@{
    'owo-agent.exe' = 'owo-agent.exe'
    'cli\owo.exe' = 'owo.exe'
    'owo-intent-gateway.exe' = 'owo-intent-gateway.exe'
    'ime-gateway-build.json' = 'ime-gateway-build.json'
}
$coreHashes = [ordered]@{}
foreach ($component in $components.GetEnumerator()) {
    $item = Join-Path $resources $component.Key
    if (-not (Test-Path -LiteralPath $item -PathType Leaf)) { throw "Baseline payload is missing $($component.Key)." }
    $target = Join-Path $binaries $component.Value
    if (Test-Path -LiteralPath $target) { throw "Existing binary destination: $target. Use a fresh checkout." }
    Copy-Item -LiteralPath $item -Destination $target
    $coreHashes[$component.Key] = (Get-FileHash -Algorithm SHA256 -LiteralPath $item).Hash.ToLowerInvariant()
}
$baselineRg = Join-Path $resources 'tools\rg'
if (-not (Test-Path -LiteralPath (Join-Path $baselineRg 'rg.exe') -PathType Leaf)) { throw 'Baseline payload is missing rg.' }
Get-ChildItem -LiteralPath $baselineRg -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $rg -Recurse }
$agentVersion = (& (Join-Path $binaries 'owo-agent.exe') --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Unable to execute the baseline core.' }
$cliVersion = (& (Join-Path $binaries 'owo.exe') --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $agentVersion -ne $cliVersion) { throw 'Baseline CLI/core version mismatch.' }

& (Join-Path $sdk 'scripts\stage-owobot.ps1')
if ($LASTEXITCODE -ne 0) { throw 'OwOBot was not staged.' }
Push-Location -LiteralPath $electron
try {
    & npm.cmd ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'Unable to install Electron dependencies.' }
    & node --test tests/mobile-gateway.test.mjs tests/app-updater.test.mjs ../web/tests/model-routing.test.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Desktop regression tests failed.' }
    $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
    & .\node_modules\.bin\electron-builder.cmd --win nsis --x64 --publish never --config electron-builder.mobile-preflight.yml
    if ($LASTEXITCODE -ne 0) { throw 'Unable to create the candidate NSIS installer.' }
} finally {
    Pop-Location
}

$dist = Join-Path $sdk 'dist\mobile-preflight'
$candidate = Join-Path $dist 'OwO-Agent-Mobile-Preflight-0.1.6-x64.exe'
$app = Join-Path $dist 'win-unpacked\OwO Agent Mobile Preflight.exe'
$packaged = Join-Path $dist 'win-unpacked\resources'
if (-not (Test-Path -LiteralPath $candidate -PathType Leaf) -or -not (Test-Path -LiteralPath $app -PathType Leaf)) {
    throw 'Candidate installer or executable is missing.'
}
foreach ($item in $coreHashes.GetEnumerator()) {
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $packaged $item.Key)).Hash.ToLowerInvariant()
    if ($actual -ne $item.Value) { throw "Candidate changed the baseline $($item.Key)." }
}
$runtime = Join-Path $packaged 'owobot'
$identity = Get-Content -Raw -LiteralPath (Join-Path $runtime 'owobot-build.json') | ConvertFrom-Json
if ($identity.sourceCommit -ne $source -or $identity.sourceDirty -or
    (Get-FileHash -LiteralPath (Join-Path $runtime 'dist-server\index.js') -Algorithm SHA256).Hash -ne $identity.serverSha256) {
    throw 'Candidate OwOBot runtime does not match the checkout and build manifest.'
}
if (-not (Select-String -Quiet -SimpleMatch '/_owo_mobile/v1' -LiteralPath (Join-Path $runtime 'dist-server\index.js'))) {
    throw 'Packaged OwOBot is missing the mobile bridge.'
}
if (-not (Select-String -Quiet -SimpleMatch 'mobileNativeStatus' -LiteralPath (Join-Path $packaged 'web\core\mobile-settings.js'))) {
    throw 'Packaged desktop is missing native mobile settings.'
}

$copy = Join-Path $Output (Split-Path -Leaf $candidate)
Copy-Item -LiteralPath $candidate -Destination $copy
$summary = [ordered]@{
    installer = (Split-Path -Leaf $copy)
    bytes = (Get-Item -LiteralPath $copy).Length
    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $copy).Hash.ToLowerInvariant()
    sourceCommit = $source
    baselineCommit = $baseline
    baselineArtifact = 15766096350
    baselineInstallerSha256 = $baselineSha
    baselineComponentSha256 = $coreHashes
    coreVersion = $agentVersion
    owoBotServerSha256 = $identity.serverSha256
    installSmoke = 'not_run'
}
function Write-Manifest {
    $outPath = Join-Path $Output 'desktop-preflight.json'
    [System.IO.File]::WriteAllText($outPath, ($summary | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
}

Write-Manifest
if ($InstallSmoke) {
    $installation = Join-Path $work 'installed'
    $env:OWO_DESKTOP_PROFILE_DIR = Join-Path $work 'desktop-profile'
    $env:OWO_DESKTOP_DATA_ROOT = Join-Path $work 'desktop-data'
    New-Item -ItemType Directory -Path $env:OWO_DESKTOP_PROFILE_DIR,$env:OWO_DESKTOP_DATA_ROOT -Force | Out-Null
    $setup = Start-Process -FilePath $copy -ArgumentList @('/S', "/D=$installation") -WindowStyle Hidden -PassThru -Wait
    if ($setup.ExitCode -ne 0) { throw "Candidate NSIS returned $($setup.ExitCode)." }
    $installed = Join-Path $installation 'OwO Agent Mobile Preflight.exe'
    if (-not (Test-Path -LiteralPath $installed -PathType Leaf)) { throw 'NSIS did not place the candidate application.' }
    if ((Get-FileHash -LiteralPath $installed -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $app -Algorithm SHA256).Hash) {
        throw 'Installed executable does not match the verified unpacked candidate.'
    }
    $process = Start-Process -FilePath $installed -ArgumentList @('--remote-debugging-address=127.0.0.1','--remote-debugging-port=19627') -PassThru -WindowStyle Hidden
    try {
        $accountPage = $null
        for ($attempt = 0; $attempt -lt 24 -and -not $accountPage; $attempt++) {
            if ($process.HasExited) { throw "Installed app exited with code $($process.ExitCode)." }
            try {
                $tabs = Invoke-RestMethod -Uri 'http://127.0.0.1:19627/json/list' -TimeoutSec 4
                $accountPage = $tabs | Where-Object { $_.type -eq 'page' -and $_.url -match '^file:.*[/\\]account[/\\]index\.html$' } | Select-Object -First 1
            } catch {}
            if (-not $accountPage) { Start-Sleep -Milliseconds 1250 }
        }
        if (-not $accountPage) { throw 'Installed desktop did not reach its account screen.' }
        $summary.installSmoke = 'nsis_install_and_account_screen'
        Write-Manifest
    } finally {
        if (-not $process.HasExited) { Stop-Process -Id $process.Id }
    }
}
Write-Host "Candidate: $copy"
