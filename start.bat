@echo off
setlocal
cd /d "%~dp0"

if not exist "node_modules\vite\bin\vite.js" (
  echo Installing dependencies...
  call pnpm install
  if errorlevel 1 exit /b 1
)

echo Starting Pagekin web host (5182) and Vite dev server (5181)...
node scripts\dev-web.mjs
