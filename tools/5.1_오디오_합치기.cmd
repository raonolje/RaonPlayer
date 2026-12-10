@echo off
chcp 949 >nul
setlocal
rem ------------------------------------------------------------------
rem  영상(하드웨어 인코딩으로 빠르게 내보낸 MP4) + 5.1 오디오(WAV)를 합칩니다.
rem  영상은 재인코딩 없이 그대로 복사하고, 오디오만 AAC 5.1로 바꿔 넣습니다.
rem  사용법: 영상 파일과 5.1 WAV 파일을 함께 선택해서 이 파일 위에 끌어다 놓기
rem  결과: 영상과 같은 폴더에 "원래이름_5.1.mp4"
rem ------------------------------------------------------------------
set "V="
set "VN="
set "A="
for %%F in (%*) do call :pick "%%~fF" "%%~xF" "%%~dpnF"
if not defined V goto usage
if not defined A goto usage

set "FF=ffmpeg"
where ffmpeg >nul 2>nul
if errorlevel 1 set "FF=C:\ffmpeg\bin\ffmpeg.exe"
set "FP=ffprobe"
where ffprobe >nul 2>nul
if errorlevel 1 set "FP=C:\ffmpeg\bin\ffprobe.exe"

set "CH="
for /f "delims=" %%c in ('""%FP%" -v error -select_streams a:0 -show_entries stream^=channels -of csv^=p^=0 "%A%""') do set "CH=%%c"
echo 영상  : %V%
echo 오디오: %A%  (%CH%채널)
if not "%CH%"=="6" echo [주의] 오디오가 6채널(5.1)이 아닙니다. Premiere에서 오디오 채널을 5.1로 내보냈는지 확인하세요.

set "OUT=%VN%_5.1.mp4"
"%FF%" -hide_banner -v error -stats -y -i "%V%" -i "%A%" -map 0:v:0 -map 1:a:0 -c:v copy -af aformat=channel_layouts=5.1 -c:a aac -b:a 640k -movflags +faststart "%OUT%"
if errorlevel 1 goto failed
echo.
echo 완료: %OUT%
pause
exit /b 0

:failed
echo.
echo 합치기에 실패했습니다. 위 오류 메시지를 확인하세요.
pause
exit /b 1

:pick
if /i "%~2"==".wav" goto isaudio
if /i "%~2"==".flac" goto isaudio
if /i "%~2"==".aac" goto isaudio
if /i "%~2"==".m4a" goto isaudio
if /i "%~2"==".ac3" goto isaudio
set "V=%~1"
set "VN=%~3"
goto :eof
:isaudio
set "A=%~1"
goto :eof

:usage
echo 영상 파일(MP4/MOV)과 5.1 오디오 파일(WAV)을 함께 선택해서
echo 이 파일 위에 끌어다 놓으세요.
pause
exit /b 1
