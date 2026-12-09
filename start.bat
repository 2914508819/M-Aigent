@echo off
rem M-Aigent one-click start (Windows): opens the page if already running.
cd /d "%~dp0"
node scripts\launcher.mjs start
if errorlevel 1 pause
