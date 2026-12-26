#ifndef FfmpegBin
  #define FfmpegBin "..\bin\ffmpeg.exe"
#endif
#ifndef FfprobeBin
  #define FfprobeBin "..\bin\ffprobe.exe"
#endif
#ifndef MediamtxBin
  #define MediamtxBin "..\bin\mediamtx.exe"
#endif
#ifndef MediamtxLic
  #define MediamtxLic "..\bin\mediamtx-LICENSE.txt"
#endif
#ifndef NodeBin
  #define NodeBin "C:\Program Files\nodejs\node.exe"
#endif
#ifndef CloudflaredBin
  #define CloudflaredBin "C:\Program Files (x86)\cloudflared\cloudflared.exe"
#endif

[Setup]
AppId={{8D4F62C1-4B3A-4E88-9F55-742A7A1D0001}
AppName=NetVigia NVR
AppVersion=2.2.0
AppPublisher=Moises Warlen dos Reis
DefaultDirName={autopf}\NetVigia
DefaultGroupName=NetVigia NVR
DisableProgramGroupPage=yes
SetupIconFile=..\public\img\netvigia.ico
UninstallDisplayIcon={app}\NetVigia.exe
OutputDir=C:\Users\Moises\Desktop
OutputBaseFilename=NetVigia-Setup
Compression=lzma2/fast
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
WizardStyle=modern
CloseApplications=yes
ChangesAssociations=yes

[Languages]
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Tasks]
Name: "desktopicon"; Description: "Criar atalho na Area de Trabalho"; GroupDescription: "Atalhos:"; Flags: checkedonce
Name: "autostart"; Description: "Abrir bandeja NetVigia automaticamente apos o login no Windows"; GroupDescription: "Opcoes de Inicializacao:"; Flags: checkedonce
Name: "bootservice"; Description: "Iniciar gravacao automaticamente ao ligar o PC (mesmo antes da senha do Windows)"; GroupDescription: "Opcoes de Inicializacao:"; Flags: checkedonce

[Files]
Source: "..\NetVigia.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\server.js"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\package-lock.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\src\*"; DestDir: "{app}\src"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\public\*"; DestDir: "{app}\public"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\models\*"; DestDir: "{app}\models"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\node_modules\*"; DestDir: "{app}\node_modules"; Excludes: "\onnxruntime-node\bin\napi-v6\linux,\onnxruntime-node\bin\napi-v6\darwin,\onnxruntime-node\bin\napi-v6\win32\arm64"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#NodeBin}"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#FfmpegBin}"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#FfprobeBin}"; DestDir: "{app}\bin"; Flags: ignoreversion
; DLLs do FFmpeg "shared" (menor) e licenca, quando existirem em .\bin
Source: "..\bin\*.dll"; DestDir: "{app}\bin"; Flags: ignoreversion skipifsourcedoesntexist
Source: "..\bin\ffmpeg-LICENSE.txt"; DestDir: "{app}\bin"; Flags: ignoreversion skipifsourcedoesntexist
Source: "{#MediamtxBin}"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#MediamtxLic}"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#CloudflaredBin}"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "..\ARCHITECTURE.md"; DestDir: "{app}\docs"; Flags: ignoreversion skipifsourcedoesntexist
Source: "..\INSTALLATION.md"; DestDir: "{app}\docs"; Flags: ignoreversion skipifsourcedoesntexist
Source: "..\TROUBLESHOOTING.md"; DestDir: "{app}\docs"; Flags: ignoreversion skipifsourcedoesntexist

[Icons]
Name: "{group}\NetVigia NVR"; Filename: "{app}\NetVigia.exe"; IconFilename: "{app}\public\img\netvigia.ico"
Name: "{group}\Desinstalar NetVigia NVR"; Filename: "{uninstallexe}"
Name: "{autodesktop}\NetVigia NVR"; Filename: "{app}\NetVigia.exe"; IconFilename: "{app}\public\img\netvigia.ico"; Tasks: desktopicon

[Registry]
Root: HKA; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "NetVigiaNVR"; ValueData: """{app}\NetVigia.exe"" --minimized"; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""NetVigia NVR Web"""; Flags: runhidden waituntilterminated
Filename: "netsh.exe"; Parameters: "advfirewall firewall add rule name=""NetVigia NVR Web"" dir=in action=allow protocol=TCP localport=8095"; Flags: runhidden waituntilterminated
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""NetVigia NVR ONVIF"""; Flags: runhidden waituntilterminated
Filename: "netsh.exe"; Parameters: "advfirewall firewall add rule name=""NetVigia NVR ONVIF"" dir=in action=allow protocol=UDP localport=3702"; Flags: runhidden waituntilterminated
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""NetVigia NVR WebRTC ICE"""; Flags: runhidden waituntilterminated
Filename: "netsh.exe"; Parameters: "advfirewall firewall add rule name=""NetVigia NVR WebRTC ICE"" dir=in action=allow protocol=UDP localport=8189"; Flags: runhidden waituntilterminated
Filename: "netsh.exe"; Parameters: "advfirewall firewall add rule name=""NetVigia NVR WebRTC ICE TCP"" dir=in action=allow protocol=TCP localport=8189"; Flags: runhidden waituntilterminated
Filename: "ie4uinit.exe"; Parameters: "-show"; Flags: runhidden waituntilterminated
Filename: "{app}\NetVigia.exe"; Description: "Iniciar NetVigia NVR agora"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "schtasks.exe"; Parameters: "/End /TN ""NetVigiaNVR_Boot"""; Flags: runhidden waituntilterminated; RunOnceId: "EndBootTask"
Filename: "schtasks.exe"; Parameters: "/Delete /TN ""NetVigiaNVR_Boot"" /F"; Flags: runhidden waituntilterminated; RunOnceId: "DelBootTask"
Filename: "taskkill.exe"; Parameters: "/IM NetVigia.exe /F"; Flags: runhidden waituntilterminated; RunOnceId: "KillTray"
Filename: "taskkill.exe"; Parameters: "/IM mediamtx.exe /F"; Flags: runhidden waituntilterminated; RunOnceId: "KillMtx"
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""NetVigia NVR Web"""; Flags: runhidden waituntilterminated; RunOnceId: "FwDelWeb"
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""NetVigia NVR ONVIF"""; Flags: runhidden waituntilterminated; RunOnceId: "FwDelOnvif"
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""NetVigia NVR WebRTC ICE"""; Flags: runhidden waituntilterminated; RunOnceId: "FwDelIce"
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""NetVigia NVR WebRTC ICE TCP"""; Flags: runhidden waituntilterminated; RunOnceId: "FwDelIceTcp"

[UninstallDelete]
Type: files; Name: "{app}\boot-start.cmd"

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  AppDir: String;
  DataDir: String;
  CmdPath: String;
  CmdBody: String;
  ResultCode: Integer;
  TaskArgs: String;
begin
  if CurStep = ssPostInstall then
  begin
    AppDir := ExpandConstant('{app}');
    DataDir := ExpandConstant('{localappdata}\NetVigia');
    CmdPath := AppDir + '\boot-start.cmd';
    CmdBody :=
      '@echo off' + #13#10 +
      'cd /d "' + AppDir + '"' + #13#10 +
      'set "NVR_DATA_DIR=' + DataDir + '"' + #13#10 +
      'set "PORT=8095"' + #13#10 +
      'if not exist "%NVR_DATA_DIR%\logs" mkdir "%NVR_DATA_DIR%\logs"' + #13#10 +
      'if exist "%NVR_DATA_DIR%\.netvigia-stop" del /f /q "%NVR_DATA_DIR%\.netvigia-stop"' + #13#10 +
      '"' + AppDir + '\bin\node.exe" server.js >> "%NVR_DATA_DIR%\logs\netvigia-server.log" 2>&1' + #13#10;
    SaveStringToFile(CmdPath, CmdBody, False);

    if WizardIsTaskSelected('bootservice') then
    begin
      TaskArgs := '/Create /F /TN "NetVigiaNVR_Boot" /SC ONSTART /RU "NT AUTHORITY\SYSTEM" /RL HIGHEST /TR "\"' + CmdPath + '\""';
      Exec('schtasks.exe', TaskArgs, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    end
    else
    begin
      Exec('schtasks.exe', '/Delete /TN "NetVigiaNVR_Boot" /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  AppDir: String;
  PsCmd: String;
begin
  Result := '';
  AppDir := ExpandConstant('{app}');
  Exec('schtasks.exe', '/End /TN "NetVigiaNVR_Boot"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/IM NetVigia.exe /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/IM mediamtx.exe /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  PsCmd := '-NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(''' + AppDir + ''', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"';
  Exec('powershell.exe', PsCmd, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(500);
end;
