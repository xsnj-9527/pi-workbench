# Windows x64 developer build: production Node is bundled into the installer.
# Prerequisite: Rust MSVC and Visual Studio C++ Build Tools (Windows SDK).
[CmdletBinding()]
param([switch] $StageOnly)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Run on native Windows x64.' }
if (-not [Environment]::Is64BitProcess) { throw 'Use 64-bit Windows x64 PowerShell.' }

$root = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$cache = Join-Path $root '.devcache'
$runtime = Join-Path $root 'src-tauri\runtime'
$stage = Join-Path $runtime 'engine'
New-Item -ItemType Directory -Force -Path $cache,$stage | Out-Null
$nodeVersion = 'v24.24.0'
$stem = "node-$nodeVersion-win-x64"
$zipName = "$stem.zip"
$archive = Join-Path $cache $zipName
$release = "https://nodejs.org/dist/$nodeVersion"
$tauriVersion = '2.12.0'

$manifest = (Invoke-WebRequest -Uri "$release/SHASUMS256.txt" -UseBasicParsing).Content
$pattern = '(?m)^([A-Fa-f0-9]{64})[\x20\t]+' + [regex]::Escape($zipName) + '[\x20\t\r]*$'
$expected = [regex]::Match([string]$manifest, $pattern)
if (-not $expected.Success) { throw 'Official Node.js checksum is missing.' }
$sum = $expected.Groups[1].Value
if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or
    (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sum) {
    Invoke-WebRequest -Uri "$release/$zipName" -UseBasicParsing -OutFile $archive
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sum) {
    throw 'Node.js checksum mismatch. Build stopped.'
}
$cacheNode = Join-Path $cache $stem
Expand-Archive -LiteralPath $archive -DestinationPath $cache -Force
$builderNode = Join-Path $cacheNode 'node.exe'
$builderNpm = Join-Path $cacheNode 'node_modules\npm\bin\npm-cli.js'

Copy-Item -LiteralPath $builderNode -Destination (Join-Path $runtime 'node.exe') -Force
Copy-Item -LiteralPath (Join-Path $cacheNode 'LICENSE') -Destination (Join-Path $runtime 'NODE-LICENSE.txt') -Force
foreach ($relative in @('main.mjs','pi.mjs','investigation.mjs','verification.mjs','swarm.mjs','schedules.mjs','package.json','package-lock.json')) {
    Copy-Item -LiteralPath (Join-Path $root "engine\$relative") -Destination $stage -Force
}
$oldPath = $env:Path
$oldNodeOptions = $env:NODE_OPTIONS
try {
    $env:Path = "$cacheNode;$oldPath"
    $env:NODE_OPTIONS = ''
    Push-Location -LiteralPath $stage
    try {
        & $builderNode $builderNpm ci --omit=dev --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "Windows engine dependency install failed ($LASTEXITCODE)." }
    } finally { Pop-Location }

    $smokePath = Join-Path $stage 'smoke.mjs'
    Copy-Item -LiteralPath (Join-Path $root 'engine\smoke.mjs') -Destination $smokePath -Force
    try {
        & (Join-Path $runtime 'node.exe') $smokePath --demo-only
        if ($LASTEXITCODE -ne 0) { throw "Windows engine smoke check failed ($LASTEXITCODE)." }
    } finally {
        Remove-Item -LiteralPath $smokePath -Force
    }
    if ($StageOnly) { Write-Output "Staged and smoke-tested: $runtime"; return }

    $null = Get-Command cargo.exe -ErrorAction Stop
    Push-Location -LiteralPath $root
    try {
        $cli = "--package=@tauri-apps/cli@$tauriVersion"
        & $builderNode $builderNpm exec --yes $cli -- tauri build --target x86_64-pc-windows-msvc --bundles nsis
        if ($LASTEXITCODE -ne 0) { throw "Tauri build failed ($LASTEXITCODE). Check Microsoft C++ Build Tools, Windows SDK and Rust MSVC target." }
    } finally { Pop-Location }
} finally {
    $env:Path = $oldPath
    $env:NODE_OPTIONS = $oldNodeOptions
}

$bundle = Join-Path $root 'src-tauri\target\x86_64-pc-windows-msvc\release\bundle\nsis'
$installers = @(Get-ChildItem -LiteralPath $bundle -Filter '*-setup.exe' -File)
if ($installers.Count -ne 1) { throw "Expected exactly one NSIS installer in $bundle." }
Get-FileHash -LiteralPath $installers[0].FullName -Algorithm SHA256 | Format-List
