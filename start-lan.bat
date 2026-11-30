@echo off
setlocal
set "ROOT=%~dp0"
cd /d "%ROOT%"

set "PY="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%tools\python_path.ps1"`) do set "PY=%%i"
if not defined PY goto no_python
if exist "%PY%" goto have_python
echo Configured Python not found: %PY%
echo Falling back to bundled Python...
set "PY=%ROOT%runtime\python\python.exe"
if exist "%PY%" goto have_python

:no_python
echo Python not found. Run setup.bat or set the path in Settings.
exit /b 1

:have_python
set "HF_HOME=%ROOT%model"
set "HF_HUB_OFFLINE=1"
set "HF_HUB_DISABLE_TELEMETRY=1"
set "HF_HUB_DISABLE_SYMLINKS_WARNING=1"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONHOME="
set "PYTHONPATH="

set "MODEL=deepdml/faster-whisper-large-v3-turbo-ct2"
set "DEVICE_ARGS="
set "COMPUTE_ARGS="
where nvidia-smi >nul 2>&1
if errorlevel 1 goto use_cpu
nvidia-smi -L >nul 2>&1
if errorlevel 1 goto use_cpu
goto run

:use_cpu
set "MODEL=Systran/faster-whisper-small"
set "DEVICE_ARGS=--device cpu"
set "COMPUTE_ARGS=--compute-type int8"

:run
"%PY%" "%ROOT%local\app.py" --lan --auto-port --model "%MODEL%" %DEVICE_ARGS% %COMPUTE_ARGS% %*
exit /b %ERRORLEVEL%
