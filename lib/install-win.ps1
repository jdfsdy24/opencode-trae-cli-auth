#requires -Version 5.1
# No shell-interpolated paths. Only run the installer saved by the plugin.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# A parent pwsh (7+) may export incompatible editions of Utility and Archive.
# Load the built-in Windows PowerShell modules, only in this child process.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$dir = Split-Path -Parent $env:TRAECLI_STATE_DIR
$logFile = Join-Path $dir 'install.log'
$statusFile = Join-Path $dir 'install.status'
$installer = Join-Path $dir 'install.ps1'
$status = 'failed 1'
try {
    'PowerShell runner started.' | Out-File -LiteralPath $logFile -Encoding utf8 -Append
    Import-Module Microsoft.PowerShell.Utility -Force -ErrorAction Stop
    Get-Command Get-FileHash -ErrorAction Stop | Out-Null
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    foreach ($attempt in 1..3) {
        try {
            & $installer -KeepExistingCommands -NoAutoUpdate *>&1 | Out-File -LiteralPath $logFile -Encoding utf8 -Append
            $bins = @($env:TRAECLI_INSTALL_DIR, (Join-Path $env:TRAECLI_STATE_DIR 'current'))
            foreach ($bin in $bins) {
                if ((Test-Path -LiteralPath (Join-Path $bin 'traex.exe') -PathType Leaf) -or
                    (Test-Path -LiteralPath (Join-Path $bin 'bin\traex.exe') -PathType Leaf)) {
                    $status = 'ok'
                    break
                }
            }
            if ($status -eq 'ok') { break }
            throw 'Official installation did not produce traex.exe.'
        } catch {
            "Line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)" | Out-File -LiteralPath $logFile -Encoding utf8 -Append
            if ($attempt -lt 3) { Start-Sleep -Seconds 3 }
        }
    }
} catch {
    $_.Exception.Message | Out-File -LiteralPath $logFile -Encoding utf8 -Append
} finally {
    [IO.File]::WriteAllText("$statusFile.tmp", $status)
    Move-Item -LiteralPath "$statusFile.tmp" -Destination $statusFile -Force
    Remove-Item -LiteralPath (Join-Path $dir 'install.pid') -Force -ErrorAction SilentlyContinue
}
if ($status -ne 'ok') { exit 1 }
