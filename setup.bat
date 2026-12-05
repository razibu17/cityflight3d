@echo off
REM ===========================================================================
REM  CityFlight 3D - one-time setup for a new computer (Windows 10/11)
REM
REM  Double-click this file, or run it from a terminal. It does everything that
REM  "Getting started" in README.md describes, in order:
REM    1. create the Python environment (cityflight3d_venv) and install libraries
REM    2. download OpenStreetMap data for Switzerland and extract the cities
REM    3. (optional) download the national swissBUILDINGS3D 2026 file
REM    4. build the city data (terrain, buildings, trees, ...)
REM  Then start the app with run.bat.
REM
REM  Every step is skipped if its result already exists, so you can run this
REM  file again after an interruption: it continues where it stopped.
REM
REM  You need: Python 3.12 or newer (python.org, tick "Add python.exe to PATH"),
REM  an internet connection, about 5 GB of free disk space (about 50 GB with the
REM  national file), and ideally 16 GB of RAM.
REM ===========================================================================

REM setlocal = variables set here disappear when the script ends.
REM cd /d "%~dp0" = go to the folder containing this file, wherever it is started from.
setlocal
cd /d "%~dp0"
set PY=cityflight3d_venv\Scripts\python.exe

REM --- 0. Is Python installed? ----------------------------------------------
REM "where python" prints the path of python.exe; if there is none, errorlevel is 1.
where python >nul 2>nul
if errorlevel 1 (
    echo Python was not found. Install Python 3.12 or newer from https://www.python.org/
    echo and tick "Add python.exe to PATH" during the installation. Then run this file again.
    pause
    exit /b 1
)

REM --- 1. Python environment ------------------------------------------------
if not exist %PY% (
    echo.
    echo === 1/4  Creating the Python environment cityflight3d_venv ...
    python -m venv cityflight3d_venv || goto :failed
)
echo.
echo === 1/4  Installing the Python libraries (quick if they are already there) ...
%PY% -m pip install --quiet --upgrade pip
%PY% -m pip install --quiet -r tools\requirements.txt || goto :failed

REM --- 2. OpenStreetMap data --------------------------------------------------
if not exist tools\cache\pbf mkdir tools\cache\pbf
if not exist tools\cache\pbf\switzerland-latest.osm.pbf (
    echo.
    echo === 2/4  Downloading OpenStreetMap data for Switzerland (about 550 MB^) ...
    REM -L follows redirects, --fail stops on an HTTP error, -o = output file.
    REM We download to a .part file and rename it at the end, so a broken
    REM download is never mistaken for a complete one.
    curl -L --fail -o tools\cache\pbf\switzerland-latest.osm.pbf.part https://download.geofabrik.de/europe/switzerland-latest.osm.pbf || goto :failed
    move /y tools\cache\pbf\switzerland-latest.osm.pbf.part tools\cache\pbf\switzerland-latest.osm.pbf >nul
)
REM Extract again if any city is missing (for example after new ones were added).
set NEED_EXTRACT=
for %%C in (staubin bern sion neuchatel biel fribourg schaffhausen winterthur luzern stgallen lugano geneve basel lausanne zurich) do (
    if not exist tools\cache\pbf_%%C_buildings.json set NEED_EXTRACT=1
)
if defined NEED_EXTRACT (
    echo.
    echo === 2/4  Extracting the cities from the OpenStreetMap file (about 3 minutes^) ...
    %PY% tools\extract_osm.py || goto :failed
)

REM --- 3. Optional: national swissBUILDINGS3D file ----------------------------
REM Without it, build_city.py downloads small map-sheet tiles (surveyed 2015-2025).
REM The national file is newer but huge.
if not exist tools\cache\sb3d_national\*.gdb (
    echo.
    echo === 3/4  Optional: the national swissBUILDINGS3D 2026 file
    echo     It has the newest buildings, but it is a 14 GB download and needs
    echo     about 45 GB of free disk space while it is unpacked.
    echo     Without it, smaller map-sheet tiles are downloaded per city instead.
    REM "choice" waits for a key: Y sets errorlevel 1, N sets errorlevel 2.
    choice /c YN /m "    Download the national file"
    if errorlevel 2 goto :build
    if not exist tools\cache\sb3d_national mkdir tools\cache\sb3d_national
    echo     Downloading 14 GB, this can take an hour or more ...
    REM -C - = resume a broken download where it stopped.
    curl -L --fail -C - -o tools\cache\sb3d_national\sb3d_2026.gdb.zip https://data.geo.admin.ch/ch.swisstopo.swissbuildings3d_3_0/swissbuildings3d_3_0_2026/swissbuildings3d_3_0_2026_2056_5728.gdb.zip || goto :failed
    echo     Unpacking (about 31 GB^) ...
    pushd tools\cache\sb3d_national
    tar -xf sb3d_2026.gdb.zip || (popd & goto :failed)
    del sb3d_2026.gdb.zip
    popd
)

REM --- 4. Build the cities ----------------------------------------------------
:build
echo.
echo === 4/4  Building the cities. This takes from a few minutes (St-Aubin, Bern^)
echo          to about 25 minutes (Zurich^) per city. Close other heavy programs.
REM A city is skipped if it was already built (its meta.json exists).
REM To rebuild one, run:  cityflight3d_venv\Scripts\python tools\build_city.py lausanne
for %%C in (staubin bern sion neuchatel biel fribourg schaffhausen winterthur luzern stgallen lugano geneve basel lausanne zurich) do (
    if exist web\data\%%C\meta.json (
        echo     %%C already built, skipped
    ) else (
        echo.
        echo --- %%C
        %PY% tools\build_city.py %%C || goto :failed
    )
)

echo.
echo ===========================================================================
echo  Setup finished. Start the app with run.bat
echo ===========================================================================
pause
exit /b 0

:failed
echo.
echo *** Something went wrong (see the messages above^). Fix it and run setup.bat
echo *** again: the steps that already worked are skipped.
pause
exit /b 1
