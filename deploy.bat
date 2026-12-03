@echo off
REM ===========================================================================
REM  CityFlight 3D - upload the app to your own web server (nginx or Apache)
REM
REM  The app is a static website: the server only has to send files. This
REM  script copies the needed part of the "web" folder with scp (the secure
REM  copy program built into Windows 10/11). See "Publishing on a web server"
REM  in README.md for the nginx configuration.
REM
REM  Usage (from a terminal in this folder, or double-click for "all"):
REM    deploy.bat              everything: the code and all cities (~430 MB);
REM                            first removes the old building chunks (data\*\b3d) on the server
REM    deploy.bat code         only the code (after changing web\src etc., ~15 MB)
REM    deploy.bat lausanne     only one city (after rebuilding it)
REM
REM  The first time, it creates deploy_settings.bat, where you write your
REM  server's address. That file stays on your computer (it is in .gitignore).
REM ===========================================================================

setlocal
cd /d "%~dp0"

REM --- settings ----------------------------------------------------------------
REM (Inside the ( ... ) block below, a ")" that should be printed is written ^)
REM so that cmd doesn't take it as the end of the block.)
if not exist deploy_settings.bat (
    > deploy_settings.bat echo @echo off
    >> deploy_settings.bat echo REM Your web server, as  user@address  (the same as for: ssh user@address^)
    >> deploy_settings.bat echo set SERVER=user@example.ch
    >> deploy_settings.bat echo REM The folder on the server that nginx serves (its "root"^)
    >> deploy_settings.bat echo set REMOTE_DIR=/var/www/cityflight3d
    echo deploy_settings.bat was created. Open it in a text editor, write your
    echo server's address and folder, then run deploy.bat again.
    pause
    exit /b 1
)
call "%~dp0deploy_settings.bat"
if "%SERVER%"=="user@example.ch" (
    echo Please write your server's address in deploy_settings.bat first.
    pause
    exit /b 1
)

REM --- what to upload -----------------------------------------------------------
REM %1 = the first word after deploy.bat (empty when double-clicked)
set WHAT=%1
if "%WHAT%"=="" set WHAT=all
if not exist web\data\cities.json (
    echo No city data found in web\data: run setup.bat or tools\build_city.py first.
    pause
    exit /b 1
)

REM Make sure the folders exist on the server ("mkdir -p" = create, no error if they exist).
REM You may be asked for your password several times; an SSH key avoids that
REM (see README.md).
echo Preparing %REMOTE_DIR% on %SERVER% ...
ssh %SERVER% "mkdir -p %REMOTE_DIR%/data" || goto :failed

if /i "%WHAT%"=="all" goto :all
if /i "%WHAT%"=="code" goto :code
REM anything else is a city name: does that city exist?
if not exist web\data\%WHAT%\meta.json (
    echo Unknown city "%WHAT%". Built cities:
    dir /b /ad web\data
    pause
    exit /b 1
)
goto :city

:all
REM Remove the detailed building chunks of every city first (data/*/b3d): each
REM build writes a new set, and chunks a new build no longer has would
REM otherwise stay on the server forever (scp adds and replaces, never deletes).
echo Removing the old building chunks on the server ...
ssh %SERVER% "rm -rf %REMOTE_DIR%/data/*/b3d" || goto :failed
echo Uploading the code and all cities (this can take a while^) ...
REM -r = copy folders with everything inside, -C = compress on the way
scp -r -C web\index.html web\.htaccess web\src web\vendor web\assets web\data %SERVER%:%REMOTE_DIR%/ || goto :failed
goto :permissions

:code
echo Uploading the code ...
scp -r -C web\index.html web\.htaccess web\src web\vendor web\assets %SERVER%:%REMOTE_DIR%/ || goto :failed
goto :permissions

:city
echo Uploading %WHAT% ...
REM Remove the old copy first: a rebuild may have fewer detail files than before.
ssh %SERVER% "rm -rf %REMOTE_DIR%/data/%WHAT%" || goto :failed
scp -r web\data\%WHAT% web\data\cities.json %SERVER%:%REMOTE_DIR%/data/ || goto :failed
goto :permissions

:permissions
REM The web server runs as another user than you (e.g. www-data) and must be
REM allowed to read the files and open the folders. scp may create folders that
REM only you can open: then Apache answers "403 Forbidden ... unable to read
REM htaccess file". chmod -R a+rX = everyone may read (r) every file and open (X)
REM every folder, without making the files executable.
echo Setting read permissions for the web server ...
ssh %SERVER% "chmod -R a+rX %REMOTE_DIR%" || goto :failed
goto :done

:done
echo.
echo Done. Reload the page in your browser (Ctrl+F5^) to see the new version.
pause
exit /b 0

:failed
echo.
echo *** The upload failed (see the messages above^). Check the address in
echo *** deploy_settings.bat and that  ssh %SERVER%  works in a terminal.
pause
exit /b 1
