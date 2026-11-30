# Print the python.exe path that .bat launchers should use.
# Priority: settings.json -> bundled Python (portable copy).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$settings = Join-Path $root 'settings.json'

try {
    $config = Get-Content -LiteralPath $settings -Raw -Encoding UTF8 | ConvertFrom-Json
    $configured = [string]$config.python_path
    if ($configured -and (Test-Path -LiteralPath $configured -PathType Leaf)) {
        Write-Output $configured
        exit 0
    }
} catch {
}

$bundled = Join-Path $root 'runtime\python\python.exe'
if (Test-Path -LiteralPath $bundled -PathType Leaf) {
    Write-Output $bundled
    exit 0
}

Write-Error 'Python not found. Run setup.bat or set the path in Settings.'
exit 1
