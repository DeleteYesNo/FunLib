@echo off
cd /d "%~dp0"
echo Starting FunLib...
node server.js
if errorlevel 1 pause