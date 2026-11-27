@echo off
REM Start the CityFlight web server and open the browser.
REM cd /d "%~dp0" = go to the folder containing this .bat file, whatever folder you start it from.
cd /d "%~dp0"
REM %* passes on any arguments, e.g.  run.bat 9000 --no-browser
cityflight3d_venv\Scripts\python web\serve.py %*
