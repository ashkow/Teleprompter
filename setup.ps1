# Find a working system Python and run tools\bootstrap.py.
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$BootstrapArgs
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$bootstrap = Join-Path $root 'tools\bootstrap.py'

function Test-Python([string]$exe) {
    if (-not $exe -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $null }
    & $exe -c "import sys; print(sys.executable)" 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { return $null }
    $resolved = (& $exe -c "import sys; print(sys.executable)" 2>$null).Trim()
    if (-not $resolved -or $resolved -match 'WindowsApps') { return $null }
    return $resolved
}

$python = $null

# 1. Path from settings.json (if it points to a working Python).
try {
    $settings = Join-Path $root 'settings.json'
    $config = Get-Content -LiteralPath $settings -Raw -Encoding UTF8 | ConvertFrom-Json
    $python = Test-Python ([string]$config.python_path)
} catch {
}

# 2. Explicit --python argument.
if (-not $python) {
    for ($i = 0; $i -lt $BootstrapArgs.Count; $i++) {
        if ($BootstrapArgs[$i] -eq '--python' -and ($i + 1) -lt $BootstrapArgs.Count) {
            $python = Test-Python $BootstrapArgs[$i + 1]
            break
        }
    }
}

# 3. Common system locations.
if (-not $python) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python313\python.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'),
        'C:\Python312\python.exe',
        'C:\Python313\python.exe'
    )
    foreach ($candidate in $candidates) {
        $python = Test-Python $candidate
        if ($python) { break }
    }
}

# 4. py launcher.
if (-not $python -and (Get-Command py -ErrorAction SilentlyContinue)) {
    foreach ($ver in @('-3.12', '-3', '')) {
        $resolved = (& py $ver -c "import sys; print(sys.executable)" 2>$null).Trim()
        if ($LASTEXITCODE -eq 0 -and $resolved -and $resolved -notmatch 'WindowsApps') {
            $python = $resolved
            break
        }
    }
}

# 5. Bundled Python as last resort (offline portable copy).
if (-not $python) {
    $python = Test-Python (Join-Path $root 'runtime\python\python.exe')
}

if (-not $python) {
    throw 'No working Python found. Install Python 3.12 or pass --python "C:\...\python.exe".'
}

Write-Host "Using Python: $python"
& $python $bootstrap @BootstrapArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
