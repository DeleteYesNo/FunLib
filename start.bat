@echo off
rem Starts FunLib. The release zip ships its own Node.js in node\; a source
rem checkout uses the node on PATH (run "npm install" once first).
cd /d "%~dp0"
set "NODE=node"
if exist "%~dp0node\node.exe" set "NODE=%~dp0node\node.exe"
echo Starting FunLib...
"%NODE%" server.js
if errorlevel 1 pause
