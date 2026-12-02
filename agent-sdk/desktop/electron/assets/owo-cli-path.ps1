#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Install', 'Uninstall')]
    [string]$Action,

    [Parameter(Mandatory = $true)]
    [ValidateSet('CurrentUser', 'all')]
    [string]$InstallMode,

    [Parameter(Mandatory = $true)]
    [string]$CliDirectory
)

$ErrorActionPreference = 'Stop'

function Get-OwoCliPathValue {
    param([string]$PathValue, [string]$Directory, [string]$Action)

    $normalizedDirectory = $Directory.Replace('/', '\').TrimEnd('\')
    $entries = $PathValue.Split(';')
    $otherEntries = @($entries | Where-Object {
        $entry = $_.Trim().Trim('"').Replace('/', '\').TrimEnd('\')
        -not [string]::Equals($entry, $normalizedDirectory, [StringComparison]::OrdinalIgnoreCase)
    })

    if ($Action -eq 'Uninstall') {
        return ($otherEntries -join ';')
    }
    if ($otherEntries.Count -ne $entries.Length) {
        return $PathValue
    }
    if ($PathValue.Length -eq 0) {
        return $Directory
    }
    return "$PathValue;$Directory"
}

if ($CliDirectory.Contains(';')) {
    throw 'The OwO CLI directory contains a semicolon and cannot be added as a PATH entry.'
}
if ($Action -eq 'Install' -and -not (Test-Path -LiteralPath (Join-Path $CliDirectory 'owo.exe') -PathType Leaf)) {
    throw "Missing OwO CLI launcher in $CliDirectory"
}

if ($InstallMode -eq 'all') {
    $hive = [Microsoft.Win32.Registry]::LocalMachine
    $environmentKey = 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
} else {
    $hive = [Microsoft.Win32.Registry]::CurrentUser
    $environmentKey = 'Environment'
}

$key = $hive.OpenSubKey($environmentKey, $true)
if ($null -eq $key) {
    if ($Action -eq 'Uninstall') { return }
    $key = $hive.CreateSubKey($environmentKey)
}
try {
    # Keep existing percent-variable references and the original registry value type.
    $current = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $updated = Get-OwoCliPathValue -PathValue ([string]$current) -Directory $CliDirectory -Action $Action
    if ($updated -ceq [string]$current) { return }

    if ($updated.Length -eq 0) {
        $key.DeleteValue('Path', $false)
    } else {
        $kind = if ($null -ne $current) { $key.GetValueKind('Path') }
            else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
        $key.SetValue('Path', $updated, $kind)
    }
} finally {
    $key.Dispose()
}
