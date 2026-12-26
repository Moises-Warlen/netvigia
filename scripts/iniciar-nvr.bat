@echo off
cd /d "%~dp0.."
echo Iniciando MEU NVR PRO na porta 8095...
start "" "http://localhost:8095"
node server.js
pause
