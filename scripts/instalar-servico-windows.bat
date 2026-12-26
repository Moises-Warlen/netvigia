@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

:: ============================================================================
:: MEU NVR PRO - Instalador de Servico Windows (NSSM) + Firewall
:: Execute este script como Administrador (Botao direito -> Executar como adm)
:: ============================================================================

set "SERVICE_NAME=MeuNVRPro"
set "PROJECT_DIR=%~dp0.."
for %%I in ("%PROJECT_DIR%") do set "PROJECT_DIR=%%~fI"
set "NVR_PORT=8095"

:: Verifica privilegios de Administrador
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERRO] Execute este arquivo como ADMINISTRADOR.
    echo Clique com o botao direito e escolha "Executar como administrador".
    pause
    exit /b 1
)

:: Localiza node.exe
for /f "delims=" %%N in ('where node 2^>nul') do (
    set "NODE_EXE=%%N"
    goto :found_node
)
echo [ERRO] Node.js nao encontrado no PATH. Instale o Node.js v20+ primeiro.
pause
exit /b 1

:found_node
:: Localiza nssm.exe
set "NSSM_EXE="
if exist "%PROJECT_DIR%\bin\nssm.exe" set "NSSM_EXE=%PROJECT_DIR%\bin\nssm.exe"
if exist "%PROJECT_DIR%\scripts\nssm.exe" set "NSSM_EXE=%PROJECT_DIR%\scripts\nssm.exe"
if not defined NSSM_EXE (
    for /f "delims=" %%S in ('where nssm 2^>nul') do (
        set "NSSM_EXE=%%S"
        goto :found_nssm
    )
)

if not defined NSSM_EXE (
    echo [AVISO] nssm.exe nao foi encontrado!
    echo.
    echo Para instalar automaticamente via Winget no Windows 10/11, execute:
    echo   winget install NSSM.NSSM
    echo.
    echo Ou baixe nssm.exe em https://nssm.cc/download e coloque em:
    echo   %PROJECT_DIR%\bin\nssm.exe
    echo.
    pause
    exit /b 1
)

:found_nssm
echo ============================================================
echo   MEU NVR PRO - Gerenciador de Servico Windows
echo   Diretorio: %PROJECT_DIR%
echo   Node.js:   %NODE_EXE%
echo   NSSM:      %NSSM_EXE%
echo ============================================================
echo.
echo [1] Instalar e Iniciar Servico (Iniciar com o Windows)
echo [2] Remover Servico
echo [3] Reiniciar Servico
echo [4] Sair
echo.
set /p OP="Escolha uma opcao (1-4): "

if "%OP%"=="1" goto :install_service
if "%OP%"=="2" goto :remove_service
if "%OP%"=="3" goto :restart_service
exit /b 0

:install_service
if not exist "%PROJECT_DIR%\logs" mkdir "%PROJECT_DIR%\logs"

echo.
echo Instalando servico %SERVICE_NAME%...
"%NSSM_EXE%" stop %SERVICE_NAME% >nul 2>&1
"%NSSM_EXE%" remove %SERVICE_NAME% confirm >nul 2>&1

"%NSSM_EXE%" install %SERVICE_NAME% "%NODE_EXE%" "server.js"
"%NSSM_EXE%" set %SERVICE_NAME% AppDirectory "%PROJECT_DIR%"
"%NSSM_EXE%" set %SERVICE_NAME% DisplayName "Meu NVR Pro (Gravador de Video)"
"%NSSM_EXE%" set %SERVICE_NAME% Description "Sistema NVR local estilo Intelbras com Node.js e FFmpeg"
"%NSSM_EXE%" set %SERVICE_NAME% Start SERVICE_AUTO_START
"%NSSM_EXE%" set %SERVICE_NAME% AppStdout "%PROJECT_DIR%\logs\nvr-stdout.log"
"%NSSM_EXE%" set %SERVICE_NAME% AppStderr "%PROJECT_DIR%\logs\nvr-stderr.log"
"%NSSM_EXE%" set %SERVICE_NAME% AppRotateFiles 1
"%NSSM_EXE%" set %SERVICE_NAME% AppRotateBytes 5242880
"%NSSM_EXE%" set %SERVICE_NAME% AppEnvironmentExtra "PORT=%NVR_PORT%"

echo Liberando porta TCP %NVR_PORT% e UDP 3702 (ONVIF) no Firewall do Windows...
netsh advfirewall firewall delete rule name="Meu NVR Pro Web" >nul 2>&1
netsh advfirewall firewall add rule name="Meu NVR Pro Web" dir=in action=allow protocol=TCP localport=%NVR_PORT% >nul
netsh advfirewall firewall delete rule name="Meu NVR Pro ONVIF" >nul 2>&1
netsh advfirewall firewall add rule name="Meu NVR Pro ONVIF" dir=in action=allow protocol=UDP localport=3702 >nul

echo Iniciando servico...
"%NSSM_EXE%" start %SERVICE_NAME%
echo.
echo [OK] Servico %SERVICE_NAME% instalado e em execucao!
echo Acesse no navegador: http://localhost:%NVR_PORT%
pause
exit /b 0

:remove_service
echo Parando e removendo %SERVICE_NAME%...
"%NSSM_EXE%" stop %SERVICE_NAME% >nul 2>&1
"%NSSM_EXE%" remove %SERVICE_NAME% confirm
echo [OK] Servico removido.
pause
exit /b 0

:restart_service
echo Reiniciando %SERVICE_NAME%...
"%NSSM_EXE%" restart %SERVICE_NAME%
echo [OK] Servico reiniciado.
pause
exit /b 0
