# Only process names and IDs. Never record a browser command line or URL.
$ErrorActionPreference = 'Stop'
$query = "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName='traex.exe' OR ProcessName='msedge.exe' OR ProcessName='chrome.exe' OR ProcessName='firefox.exe'"
Register-WmiEvent -Query $query -SourceIdentifier TraeBrowserTrace | Out-Null
try {
    & bun test/windows-smoke.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Windows smoke test failed' }
    Start-Sleep -Seconds 2
    $starts = @(Get-Event -SourceIdentifier TraeBrowserTrace | ForEach-Object { $_.SourceEventArgs.NewEvent })
    $cli = @($starts | Where-Object ProcessName -eq 'traex.exe' | ForEach-Object { $_.ProcessID })
    $browsers = @($starts | Where-Object ProcessName -ne 'traex.exe')
    if ($cli.Count -lt 2 -or $browsers.Count -lt 2) { throw 'Insufficient trace events' }
    $extra = @($browsers | Where-Object { $cli -contains $_.ParentProcessID })
    if ($extra.Count) { throw 'The CLI opened a browser outside the host handoff' }
    Write-Host 'Windows process trace: 0 browser launches by the official CLI'
} finally {
    Unregister-Event -SourceIdentifier TraeBrowserTrace
}
