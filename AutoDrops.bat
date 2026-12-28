@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist "node_modules\electron\dist\electron.exe" (
  echo [AutoDrops] 의존성을 설치하는 중입니다...
  call npm install
  if errorlevel 1 (
    echo [AutoDrops] npm install 실패.
    pause
    exit /b 1
  )
)

if not exist "assets\icon.ico" (
  echo [AutoDrops] 아이콘 리소스를 생성하는 중입니다...
  call npm run icons
  if errorlevel 1 (
    echo [AutoDrops] 아이콘 생성 실패.
    pause
    exit /b 1
  )
)

if not exist "dist\index.html" (
  echo [AutoDrops] 앱을 빌드하는 중입니다...
  call npm run build
  if errorlevel 1 (
    echo [AutoDrops] 빌드 실패.
    pause
    exit /b 1
  )
)

if not exist "dist-electron\electron\main.js" (
  echo [AutoDrops] Electron 메인 프로세스를 빌드하는 중입니다...
  call npm run build:electron
  if errorlevel 1 (
    echo [AutoDrops] Electron 빌드 실패.
    pause
    exit /b 1
  )
)

start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
