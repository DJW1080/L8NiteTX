@echo off
setlocal EnableExtensions DisableDelayedExpansion
title L8Nite TX line-in encoder setup
echo Checking Windows version...
powershell.exe -NoProfile -Command "$os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 22000 -or $os.Caption -notmatch 'Windows 11') { exit 1 }"
if errorlevel 1 (
    echo This installer requires Windows 11.
    goto failed
)

set "appDir=%LOCALAPPDATA%\L8Nite TX\Encoder"
set "PATH=%PATH%;%LOCALAPPDATA%\Microsoft\WinGet\Links;%SystemRoot%\System32\OpenSSH"
call :findPython
if not defined pythonExe (
    call :installPackage Python.Python.3.12
    call :refreshPath
    call :findPython
)
if not defined pythonExe (
    echo Python 3.8 or newer was not found after installation. Reopen this installer.
    goto failed
)

call :findFFmpeg
if not defined ffmpegExe (
    call :installPackage Gyan.FFmpeg
    call :refreshPath
    call :findFFmpeg
)
if not defined ffmpegExe (
    echo No FFmpeg with DirectShow recording and libmp3lame encoding was found after setup.
    goto failed
)

call :findSSH
if not defined sshExe (
    echo Installing the Windows OpenSSH Client. Windows will request administrator permission.
    powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $p = Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoProfile -Command Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0 -ErrorAction Stop' -Wait -PassThru; exit $p.ExitCode"
    if errorlevel 1 goto failed
    call :findSSH
    if not defined sshExe (
        echo OpenSSH Client needs a new session. Reopen this installer after installing OpenSSH Client.
        goto failed
    )
)

echo Installing the station encoder and creating your Start menu shortcut...
set "installerFile=%~f0"
powershell.exe -NoProfile -Command ^
    "$ErrorActionPreference='Stop';" ^
    "$app=$env:appDir; $tmp=Join-Path $env:TEMP ([Guid]::NewGuid());" ^
    "$null=New-Item -Path $tmp -ItemType Directory;" ^
    "try {" ^
    "  foreach($name in 'launch-line-in.py','line-in-encoder.py') {" ^
    "    $dest=Join-Path $tmp $name; $prefix=':: '+$name+' ';" ^
    "    $lines=@([IO.File]::ReadAllLines($env:installerFile) | Where-Object {$_.StartsWith($prefix)} | ForEach-Object {$_.Substring($prefix.Length)});" ^
    "    if(!$lines.Count){throw 'Incomplete installer download.'}; [IO.File]::WriteAllText($dest, ($lines -join [char]10)+[char]10);" ^
    "    & $env:pythonExe -m py_compile $dest; if($LASTEXITCODE -ne 0){throw 'Bundled encoder failed validation.'}" ^
    "  }" ^
    "  $null=New-Item $app -ItemType Directory -Force;" ^
    "  foreach($name in 'launch-line-in.py','line-in-encoder.py'){Copy-Item -LiteralPath (Join-Path $tmp $name) -Destination (Join-Path $app $name) -Force}" ^
    "  $tools=@{ffmpeg=$env:ffmpegExe; ssh=$env:sshExe} | ConvertTo-Json;" ^
    "  [IO.File]::WriteAllText((Join-Path $app 'windows-tools.json'),$tools);" ^
    "  $shell=New-Object -ComObject WScript.Shell; $shortcut=$shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'L8Nite TX Line-In Encoder.lnk'));" ^
    "  $shortcut.TargetPath=$env:pythonExe; $shortcut.Arguments=[string][char]34+(Join-Path $app 'launch-line-in.py')+[char]34; $shortcut.WorkingDirectory=$app; $shortcut.Save();" ^
    "} finally {Remove-Item -LiteralPath $tmp -Recurse -Force}"
if errorlevel 1 goto failed
echo Installed. Open L8Nite TX Line-In Encoder from the Start menu.
pause
exit /b 0

:findPython
set "pythonExe="
rem Discover the real interpreter so the Start menu shortcut opens its console directly.
for /f "delims=" %%P in ('py.exe -3 -c "import sys; print(sys.executable) if sys.version_info[:2] >= (3,8) else None" 2^>nul') do if exist "%%P" set "pythonExe=%%P"
if defined pythonExe exit /b 0
if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" (
    set "pythonExe=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
    exit /b 0
)
for /f "delims=" %%P in ('where.exe python.exe 2^>nul ^| findstr /v /i "\\WindowsApps\\"') do if not defined pythonExe (
    "%%P" -c "import sys; sys.exit(sys.version_info[:2] < (3,8))" 2>nul
    if not errorlevel 1 set "pythonExe=%%P"
)
exit /b 0

:findFFmpeg
rem A different FFmpeg earlier on PATH may lack the DirectShow capture device.
set "ffmpegExe="
for /f "delims=" %%P in ('where.exe $PATH:ffmpeg.exe 2^>nul') do if not defined ffmpegExe (
    set "candidate=%%P"
    call :checkFFmpeg
)
exit /b 0

:checkFFmpeg
"%candidate%" -hide_banner -devices 2>nul | findstr /c:" dshow " >nul
if errorlevel 1 exit /b 1
"%candidate%" -hide_banner -encoders 2>nul | findstr /c:" libmp3lame " >nul
if errorlevel 1 exit /b 1
set "ffmpegExe=%candidate%"
exit /b 0

:findSSH
set "sshExe="
if exist "%SystemRoot%\System32\OpenSSH\ssh.exe" set "sshExe=%SystemRoot%\System32\OpenSSH\ssh.exe"
for /f "delims=" %%P in ('where.exe $PATH:ssh.exe 2^>nul') do if not defined sshExe set "sshExe=%%P"
exit /b 0

:refreshPath
rem WinGet can change the registered PATH without updating this installer process.
for /f "delims=" %%P in ('powershell.exe -NoProfile -Command "[Environment]::ExpandEnvironmentVariables([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))"') do set "PATH=%PATH%;%%P"
exit /b 0

:installPackage
where.exe /q winget.exe
if errorlevel 1 (
    echo Windows App Installer ^(winget^) is needed to install %1. Install App Installer from the Microsoft Store and reopen setup.
    exit /b 1
)
echo Installing %1 with Windows Package Manager...
winget.exe install --exact --id %1 --source winget --scope user
exit /b %errorlevel%

:failed
echo Setup did not complete. Review the message above.
pause
exit /b 1
:: line-in-encoder.py """Send a Windows or Linux PC recording input through the station's studio tunnel."""
:: line-in-encoder.py import base64
:: line-in-encoder.py import getpass
:: line-in-encoder.py import http.client
:: line-in-encoder.py import json
:: line-in-encoder.py import os
:: line-in-encoder.py import queue
:: line-in-encoder.py import re
:: line-in-encoder.py import select
:: line-in-encoder.py import shutil
:: line-in-encoder.py import socket
:: line-in-encoder.py import subprocess
:: line-in-encoder.py import sys
:: line-in-encoder.py import threading
:: line-in-encoder.py import time
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py FFMPEG = os.environ.get("L8NITE_FFMPEG") or "ffmpeg"
:: line-in-encoder.py START_TIMEOUT = 8
:: line-in-encoder.py CAPTURE_TIMEOUT = 3
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py class SourceLoginRejected(ValueError):
:: line-in-encoder.py     pass
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py def windows_inputs(listing):
:: line-in-encoder.py     devices = []
:: line-in-encoder.py     lines = listing.splitlines()
:: line-in-encoder.py     for index, line in enumerate(lines):
:: line-in-encoder.py         device = re.search(r'"(.+)" \(([^)]+)\)$', line.rstrip())
:: line-in-encoder.py         if not device or "audio" not in device.group(2).split(", "):
:: line-in-encoder.py             continue
:: line-in-encoder.py         label = device.group(1)
:: line-in-encoder.py         # DirectShow may give several physical inputs the same friendly name.
:: line-in-encoder.py         next_line = lines[index + 1] if index + 1 < len(lines) else ""
:: line-in-encoder.py         alternative = re.search(r'Alternative name "(.+)"$', next_line.rstrip())
:: line-in-encoder.py         identifier = alternative.group(1) if alternative else label
:: line-in-encoder.py         devices.append((label, ["-f", "dshow", "-i", "audio=" + identifier]))
:: line-in-encoder.py     return devices
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py def inputs():
:: line-in-encoder.py     if sys.platform == "win32":
:: line-in-encoder.py         listing = subprocess.run(
:: line-in-encoder.py             [FFMPEG, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
:: line-in-encoder.py             capture_output=True, encoding="utf-8", errors="replace",
:: line-in-encoder.py         )
:: line-in-encoder.py         return windows_inputs(listing.stderr)
:: line-in-encoder.py     if sys.platform.startswith("linux"):
:: line-in-encoder.py         devices = subprocess.check_output(["pactl", "--format=json", "list", "sources"], text=True)
:: line-in-encoder.py         return [(device["description"], ["-f", "pulse", "-i", device["name"]])
:: line-in-encoder.py                 for device in json.loads(devices) if not device["name"].endswith(".monitor")]
:: line-in-encoder.py     raise ValueError("This encoder supports Windows and Linux.")
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py class Capture:
:: line-in-encoder.py     """Read the FFmpeg pipe off the main thread, including on Windows."""
:: line-in-encoder.py 
:: line-in-encoder.py     def __init__(self, encoder):
:: line-in-encoder.py         self.encoder = encoder
:: line-in-encoder.py         self.packets = queue.Queue(maxsize=8)
:: line-in-encoder.py         self.stopping = threading.Event()
:: line-in-encoder.py         self.reader = threading.Thread(target=self._pump, daemon=True)
:: line-in-encoder.py         self.reader.start()
:: line-in-encoder.py 
:: line-in-encoder.py     def _pump(self):
:: line-in-encoder.py         while not self.stopping.is_set():
:: line-in-encoder.py             try:
:: line-in-encoder.py                 packet = self.encoder.stdout.read1(8192)
:: line-in-encoder.py             except OSError:
:: line-in-encoder.py                 packet = b""
:: line-in-encoder.py             while not self.stopping.is_set():
:: line-in-encoder.py                 try:
:: line-in-encoder.py                     self.packets.put(packet, timeout=0.1)
:: line-in-encoder.py                     break
:: line-in-encoder.py                 except queue.Full:
:: line-in-encoder.py                     continue
:: line-in-encoder.py             if not packet:
:: line-in-encoder.py                 return
:: line-in-encoder.py 
:: line-in-encoder.py     def read(self, relay=None):
:: line-in-encoder.py         first = relay is None
:: line-in-encoder.py         deadline = time.monotonic() + (START_TIMEOUT if first else CAPTURE_TIMEOUT)
:: line-in-encoder.py         data = bytearray()
:: line-in-encoder.py         while True:
:: line-in-encoder.py             if relay is not None:
:: line-in-encoder.py                 readable, _, errors = select.select([relay], [], [relay], 0)
:: line-in-encoder.py                 if errors or (readable and not relay.recv(4096)):
:: line-in-encoder.py                     raise ConnectionError("Studio closed the input.")
:: line-in-encoder.py             remaining = deadline - time.monotonic()
:: line-in-encoder.py             if remaining <= 0:
:: line-in-encoder.py                 raise ValueError("Audio capture stalled. Check the input device and restart the encoder.")
:: line-in-encoder.py             try:
:: line-in-encoder.py                 packet = self.packets.get(timeout=min(0.1, remaining))
:: line-in-encoder.py             except queue.Empty:
:: line-in-encoder.py                 continue
:: line-in-encoder.py             if not packet:
:: line-in-encoder.py                 return b""
:: line-in-encoder.py             data.extend(packet)
:: line-in-encoder.py             if not first:
:: line-in-encoder.py                 return data
:: line-in-encoder.py             if len(data) >= 4096:
:: line-in-encoder.py                 # The pipe has no ID3 or Xing tags. Verify consecutive MPEG-1
:: line-in-encoder.py                 # Layer III frames at the configured 320 kbps and 44.1 kHz.
:: line-in-encoder.py                 frame = 144 * 320000 // 44100 + ((data[2] >> 1) & 1)
:: line-in-encoder.py                 for offset in (0, frame):
:: line-in-encoder.py                     if data[offset:offset+2] != b"\xff\xfb" or data[offset+2] & 0xfc != 0xe0:
:: line-in-encoder.py                         return b""
:: line-in-encoder.py                 return data
:: line-in-encoder.py 
:: line-in-encoder.py     def stop(self):
:: line-in-encoder.py         self.stopping.set()
:: line-in-encoder.py         if self.encoder.poll() is None:
:: line-in-encoder.py             self.encoder.kill()
:: line-in-encoder.py         self.reader.join(timeout=2)
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py def broadcast(capture, password, port=8005):
:: line-in-encoder.py     command = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", *capture,
:: line-in-encoder.py                "-vn", "-ac", "2", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "320k",
:: line-in-encoder.py                "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "-flush_packets", "1", "pipe:1"]
:: line-in-encoder.py     with subprocess.Popen(command, stdout=subprocess.PIPE) as encoder:
:: line-in-encoder.py         audio = Capture(encoder)
:: line-in-encoder.py         try:
:: line-in-encoder.py             first = audio.read()
:: line-in-encoder.py             if not first:
:: line-in-encoder.py                 raise ValueError("No audio was captured. Check the selected input in your sound settings.")
:: line-in-encoder.py             with socket.create_connection(("127.0.0.1", port), timeout=8) as relay:
:: line-in-encoder.py                 token = base64.b64encode(("source:" + password).encode()).decode()
:: line-in-encoder.py                 relay.sendall(("SOURCE /studio HTTP/1.0\r\nAuthorization: Basic " + token +
:: line-in-encoder.py                                "\r\nContent-Type: audio/mpeg\r\n\r\n").encode("ascii"))
:: line-in-encoder.py                 response = http.client.HTTPResponse(relay)
:: line-in-encoder.py                 try:
:: line-in-encoder.py                     response.begin()
:: line-in-encoder.py                     if response.status == 401:
:: line-in-encoder.py                         raise SourceLoginRejected("HTTP 401: the studio rejected the encoder source password.")
:: line-in-encoder.py                     if response.status == 403 and "mount" in response.reason.lower():
:: line-in-encoder.py                         raise ValueError("HTTP 403: another encoder is connected to /studio. Release it before starting this input.")
:: line-in-encoder.py                     if response.status != 200:
:: line-in-encoder.py                         raise ValueError(f"Studio declined the input (HTTP {response.status}).")
:: line-in-encoder.py                     try:
:: line-in-encoder.py                         relay.settimeout(CAPTURE_TIMEOUT)
:: line-in-encoder.py                         relay.sendall(first)
:: line-in-encoder.py                         print("Sending line-in to /studio. Press Ctrl+C to stop.", flush=True)
:: line-in-encoder.py                         while chunk := audio.read(relay):
:: line-in-encoder.py                             relay.sendall(chunk)
:: line-in-encoder.py                     except (ConnectionError, socket.timeout) as error:
:: line-in-encoder.py                         raise ValueError("The studio connection closed. Check the SSH tunnel and whether another encoder is using /studio.") from error
:: line-in-encoder.py                 finally:
:: line-in-encoder.py                     response.close()
:: line-in-encoder.py             if encoder.wait(timeout=2):
:: line-in-encoder.py                 raise ValueError("Audio capture stopped. Check the input device.")
:: line-in-encoder.py         finally:
:: line-in-encoder.py             audio.stop()
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py def main():
:: line-in-encoder.py     if not shutil.which(FFMPEG):
:: line-in-encoder.py         raise ValueError("Install FFmpeg and add it to PATH before starting the encoder.")
:: line-in-encoder.py     sources = inputs()
:: line-in-encoder.py     if not sources:
:: line-in-encoder.py         raise ValueError("No recording inputs found. Enable line-in or connect a USB audio interface.")
:: line-in-encoder.py     for index, (label, _) in enumerate(sources, 1):
:: line-in-encoder.py         print(f"{index}. {label}")
:: line-in-encoder.py     selection = input("Choose the line-in or USB recording input: ").strip()
:: line-in-encoder.py     if not selection.isdecimal() or not 1 <= int(selection) <= len(sources):
:: line-in-encoder.py         raise ValueError("Invalid input selection.")
:: line-in-encoder.py     label, capture = sources[int(selection) - 1]
:: line-in-encoder.py     if input(f"Broadcast {label} in place of the playlist? [y/N] ").strip().lower() != "y":
:: line-in-encoder.py         return
:: line-in-encoder.py     print("Use the encoder password for /studio from /etc/l8nite-tx/studio on the station server.")
:: line-in-encoder.py     while True:
:: line-in-encoder.py         password = getpass.getpass("Encoder source password (Enter to cancel): ")
:: line-in-encoder.py         if not password:
:: line-in-encoder.py             return
:: line-in-encoder.py         try:
:: line-in-encoder.py             broadcast(capture, password)
:: line-in-encoder.py             return
:: line-in-encoder.py         except SourceLoginRejected as error:
:: line-in-encoder.py             print(error, file=sys.stderr)
:: line-in-encoder.py 
:: line-in-encoder.py 
:: line-in-encoder.py if __name__ == "__main__":
:: line-in-encoder.py     try:
:: line-in-encoder.py         main()
:: line-in-encoder.py     except KeyboardInterrupt:
:: line-in-encoder.py         print("\nEncoder stopped.")
:: line-in-encoder.py     except (OSError, ValueError, subprocess.SubprocessError, EOFError, http.client.HTTPException) as error:
:: line-in-encoder.py         sys.exit(f"Encoder stopped: {error}")
:: launch-line-in.py """Open the station SSH tunnel and run the PC line-in encoder in this terminal."""
:: launch-line-in.py import json
:: launch-line-in.py import os
:: launch-line-in.py from pathlib import Path
:: launch-line-in.py import re
:: launch-line-in.py import subprocess
:: launch-line-in.py import sys
:: launch-line-in.py 
:: launch-line-in.py APP_DIR = Path(__file__).resolve().parent
:: launch-line-in.py READY = "L8NITE_ENCODER_READY"
:: launch-line-in.py 
:: launch-line-in.py 
:: launch-line-in.py def windows_tools(directory):
:: launch-line-in.py     manifest = directory / "windows-tools.json"
:: launch-line-in.py     if not manifest.exists():
:: launch-line-in.py         return None
:: launch-line-in.py     try:
:: launch-line-in.py         paths = json.loads(manifest.read_text(encoding="utf-8"))
:: launch-line-in.py         for key in ("ssh", "ffmpeg"):
:: launch-line-in.py             path = Path(paths[key])
:: launch-line-in.py             if not path.is_absolute() or not path.is_file():
:: launch-line-in.py                 raise ValueError(key)
:: launch-line-in.py     except (OSError, ValueError, TypeError, KeyError) as error:
:: launch-line-in.py         raise ValueError("The installed encoder tools have moved or are unavailable. Run the Windows installer again.") from error
:: launch-line-in.py     return paths
:: launch-line-in.py 
:: launch-line-in.py 
:: launch-line-in.py def station_login():
:: launch-line-in.py     config = (Path(os.environ["LOCALAPPDATA"]) / "L8Nite TX" if sys.platform == "win32"
:: launch-line-in.py               else Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "l8nite-tx")
:: launch-line-in.py     settings = config / "ssh-login.txt"
:: launch-line-in.py     saved = settings.read_text(encoding="utf-8").strip() if settings.is_file() else ""
:: launch-line-in.py     prompt = "Station SSH login (user@server)"
:: launch-line-in.py     value = input(f"{prompt} [{saved}]: " if saved else prompt + ": ").strip() or saved
:: launch-line-in.py     if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*", value):
:: launch-line-in.py         raise ValueError("Enter the SSH username and hostname or IPv4 address, for example operator@radio.example.com.")
:: launch-line-in.py     return value, settings
:: launch-line-in.py 
:: launch-line-in.py 
:: launch-line-in.py def run():
:: launch-line-in.py     tools = windows_tools(APP_DIR) if sys.platform == "win32" else None
:: launch-line-in.py     environment = os.environ.copy()
:: launch-line-in.py     if tools:
:: launch-line-in.py         environment["L8NITE_FFMPEG"] = tools["ffmpeg"]
:: launch-line-in.py     elif sys.platform == "win32":
:: launch-line-in.py         # Older installs can have a WinGet link before Explorer sees the new PATH.
:: launch-line-in.py         links = Path(os.environ["LOCALAPPDATA"]) / "Microsoft" / "WinGet" / "Links"
:: launch-line-in.py         environment["PATH"] = os.pathsep.join((os.environ.get("PATH", ""), str(links)))
:: launch-line-in.py     login, settings = station_login()
:: launch-line-in.py     print(f"Opening studio tunnel to {login}.", flush=True)
:: launch-line-in.py     # SSH reads login prompts from the terminal. Its separate stdin pipe lets
:: launch-line-in.py     # us end only this session when capture stops, also on Windows OpenSSH.
:: launch-line-in.py     command = [tools["ssh"] if tools else "ssh", "-T", "-o", "StrictHostKeyChecking=ask", "-o", "ExitOnForwardFailure=yes",
:: launch-line-in.py                "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
:: launch-line-in.py                "-L", "127.0.0.1:8005:127.0.0.1:8005", login, f"echo {READY} && cat >/dev/null"]
:: launch-line-in.py     with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as tunnel:
:: launch-line-in.py         try:
:: launch-line-in.py             for line in tunnel.stdout:
:: launch-line-in.py                 if line.strip() == READY.encode("ascii"):
:: launch-line-in.py                     break
:: launch-line-in.py             else:
:: launch-line-in.py                 raise ValueError("Could not open the studio tunnel. Check the SSH login and that local port 8005 is available.")
:: launch-line-in.py             settings.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
:: launch-line-in.py             settings.write_text(login + "\n", encoding="utf-8")
:: launch-line-in.py             subprocess.run([sys.executable, str(APP_DIR / "line-in-encoder.py")], check=True, env=environment)
:: launch-line-in.py         finally:
:: launch-line-in.py             tunnel.stdin.close()
:: launch-line-in.py             try:
:: launch-line-in.py                 tunnel.wait(timeout=3)
:: launch-line-in.py             except subprocess.TimeoutExpired:
:: launch-line-in.py                 tunnel.kill()
:: launch-line-in.py 
:: launch-line-in.py 
:: launch-line-in.py if __name__ == "__main__":
:: launch-line-in.py     try:
:: launch-line-in.py         run()
:: launch-line-in.py     except KeyboardInterrupt:
:: launch-line-in.py         print("\nEncoder stopped.")
:: launch-line-in.py     except (EOFError, OSError, ValueError, subprocess.SubprocessError) as error:
:: launch-line-in.py         print(f"Encoder stopped: {error}", file=sys.stderr)
:: launch-line-in.py         if sys.stdin.isatty():
:: launch-line-in.py             input("Press Enter to close.")
:: launch-line-in.py         sys.exit(1)
