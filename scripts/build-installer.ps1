$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location $RootDir

$Csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (!(Test-Path $Csc)) { throw "csc.exe nao encontrado." }

Write-Host "1. Compilando NetVigia.exe..."
& $Csc /target:winexe /platform:x64 /optimize+ /win32icon:"public\img\netvigia.ico" /out:"NetVigia.exe" "scripts\NetVigiaLauncher.cs"
if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar NetVigia.exe" }

$Iscc = @(
  "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
  "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
  "C:\Program Files\Inno Setup 6\ISCC.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (!$Iscc) { throw "Inno Setup 6 (ISCC.exe) nao encontrado." }

$NodeBin = (Get-Command node).Source
$FfmpegBin = (Get-Command ffmpeg).Source
$FfprobeBin = (Get-Command ffprobe).Source
$MediamtxBin = Join-Path $RootDir "bin\mediamtx.exe"
$MediamtxLic = Join-Path $RootDir "bin\mediamtx-LICENSE.txt"
$CloudflaredBin = (Get-Command cloudflared).Source

if (!(Test-Path $MediamtxBin)) { throw "bin\mediamtx.exe nao encontrado." }

Write-Host "2. Gerando instalador universal NetVigia-Setup.exe na Area de Trabalho..."
& $Iscc `
  "/DNodeBin=$NodeBin" `
  "/DFfmpegBin=$FfmpegBin" `
  "/DFfprobeBin=$FfprobeBin" `
  "/DMediamtxBin=$MediamtxBin" `
  "/DMediamtxLic=$MediamtxLic" `
  "/DCloudflaredBin=$CloudflaredBin" `
  "scripts\NetVigiaInstaller.iss"

if ($LASTEXITCODE -ne 0) { throw "Falha ao gerar instalador." }
Write-Host "Concluido! Instalador criado em: C:\Users\Moises\Desktop\NetVigia-Setup.exe"
