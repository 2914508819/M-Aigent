@echo off
rem M-Aigent one-click stop (Windows).
cd /d "%~dp0"
node scripts\launcher.mjs stop
if errorlevel 1 pause
