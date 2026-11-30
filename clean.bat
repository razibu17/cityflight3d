@echo off
REM ===========================================================================
REM  CityFlight 3D - free disk space ("make clean")
REM
REM  Deletes the download cache tools\cache (about 35 GB with all nine cities):
REM  the national swisstopo buildings database, the OpenStreetMap file, the
REM  terrain tiles, the building register and the cadastral survey downloads.
REM  Everything in it can be downloaded again (setup.bat or build_city.py do it
REM  automatically, which takes a few hours).
REM
REM  It KEEPS:
REM    web\data            the finished cities: the app still runs (run.bat)
REM                        and can still be uploaded (deploy.bat)
REM    cityflight3d_venv   the Python environment
REM
REM  Usage:  clean.bat          (asks before deleting)
REM ===========================================================================

setlocal
cd /d "%~dp0"

if not exist tools\cache (
    echo Nothing to clean: tools\cache does not exist.
    pause
    exit /b 0
)

echo This deletes tools\cache: all downloaded data used to build the cities
echo (about 35 GB). The built cities in web\data are kept.
echo.
REM choice waits for Y or N; "errorlevel 2" means N was pressed
choice /c YN /m "Delete the download cache now"
if errorlevel 2 (
    echo Nothing deleted.
    pause
    exit /b 0
)

REM rmdir /s = remove the folder with everything inside, /q = without asking for each file
rmdir /s /q tools\cache
if exist tools\cache (
    echo *** Some files could not be deleted: is a build still running?
    pause
    exit /b 1
)
echo Done: tools\cache deleted.
pause
