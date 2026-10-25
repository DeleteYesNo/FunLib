# Build the Windows release: dist\FunLib-<version>-windows-x64.zip
#
#   powershell -ExecutionPolicy Bypass -File packaging\build.ps1
#
# Needs git, Node.js and network access. The node.exe running this is the one
# shipped, so the native modules npm builds or downloads match it. The zip
# holds one FunLib\ folder: the committed files, production node_modules,
# node\node.exe and ffmpeg\ffmpeg.exe. No data\: the server creates it on first
# start, so extracting a newer zip over an old folder keeps the library,
# settings and thumbnails.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# Windows' own bsdtar: a Git Bash tar earlier on PATH reads "E:\..." as a host
# name and cannot write zips.
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$dist = Join-Path $root 'dist'
$stage = Join-Path $dist 'FunLib'
if (Test-Path $dist) { Remove-Item -Recurse -Force $dist }
New-Item -ItemType Directory -Force $stage | Out-Null

# 1. The committed files only: never data\, thumbnails or backups
git archive --format=tar -o "$dist\src.tar" HEAD
if ($LASTEXITCODE) { throw "git archive failed ($LASTEXITCODE)" }
& $tar -x -f "$dist\src.tar" -C $stage
if ($LASTEXITCODE) { throw "extracting the sources failed ($LASTEXITCODE)" }
Remove-Item "$dist\src.tar"
Remove-Item -Recurse -Force "$stage\.github", "$stage\packaging" -ErrorAction SilentlyContinue

# 2. Production dependencies for the Node that ships. npm looks for the
#    nearest package.json upwards: without one in the stage it would run in
#    the checkout itself and replace its node_modules.
if (-not (Test-Path "$stage\package.json")) { throw "no package.json in $stage" }
Push-Location $stage
npm ci --omit=dev --no-audit --no-fund
if ($LASTEXITCODE) { throw "npm ci failed ($LASTEXITCODE)" }
Pop-Location
$node = (Get-Command node).Source
New-Item -ItemType Directory -Force "$stage\node" | Out-Null
Copy-Item $node "$stage\node\node.exe"
$nodeLicense = Join-Path (Split-Path $node) 'LICENSE'
if (Test-Path $nodeLicense) { Copy-Item $nodeLicense "$stage\node\LICENSE" }

# 3. ffmpeg for thumbnails: Gyan's GPL "essentials" build, unmodified; its
#    license and readme (which names the sources) go along
$ff = '9.0.2'
$ffSha256 = '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba'
$ffZip = "$dist\ffmpeg.zip"
Invoke-WebRequest "https://github.com/GyanD/codexffmpeg/releases/download/$ff/ffmpeg-$ff-essentials_build.zip" -OutFile $ffZip
if ((Get-FileHash $ffZip -Algorithm SHA256).Hash -ne $ffSha256) { throw "ffmpeg $ff download does not match its pinned SHA-256" }
New-Item -ItemType Directory -Force "$stage\ffmpeg" | Out-Null
& $tar -x -f $ffZip -C "$stage\ffmpeg" --strip-components 1 "ffmpeg-$ff-essentials_build/bin/ffmpeg.exe" "ffmpeg-$ff-essentials_build/LICENSE" "ffmpeg-$ff-essentials_build/README.txt"
Move-Item "$stage\ffmpeg\bin\ffmpeg.exe" "$stage\ffmpeg\ffmpeg.exe"
Remove-Item "$stage\ffmpeg\bin", $ffZip

# 4. Zip
$zip = "$dist\FunLib-$version-windows-x64.zip"
& $tar -a -c --options zip:compression=deflate -f $zip -C $dist FunLib
if ($LASTEXITCODE) { throw "zip failed ($LASTEXITCODE)" }
"Built $zip ($([math]::Round((Get-Item $zip).Length / 1MB)) MB)"
