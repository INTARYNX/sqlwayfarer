# Builds helper/SqlWayfarerSspi.exe (Windows integrated authentication) with
# the C# compiler that ships with the .NET Framework: nothing to install.
# That compiler only speaks C# 5, which the source is written in.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'csc.exe (.NET Framework 4) not found.' }

$source = Join-Path $root 'helper\SqlWayfarerSspi.cs'
$output = Join-Path $root 'helper\SqlWayfarerSspi.exe'

& $csc /nologo /target:exe /platform:anycpu /optimize+ "/out:$output" `
    /r:System.dll /r:System.Core.dll /r:System.Data.dll /r:System.Web.Extensions.dll $source
if ($LASTEXITCODE -ne 0) { throw 'Building the helper failed.' }

# The fingerprint shipped next to the executable: the extension checks it
# before starting the helper (database/SspiPool.js), and the CI package job
# builds the helper from the source and checks it the same way.
$hash = (Get-FileHash -Algorithm SHA256 -Path $output).Hash.ToLowerInvariant()
$manifest = "$output.sha256"
Set-Content -Path $manifest -Value "$hash  SqlWayfarerSspi.exe" -Encoding ascii -NoNewline
Write-Host "Built $output"
Write-Host "SHA-256 $hash"
