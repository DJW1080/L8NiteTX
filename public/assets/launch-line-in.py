"""Open the station SSH tunnel and run the PC line-in encoder in this terminal."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

APP_DIR = Path(__file__).resolve().parent
READY = "L8NITE_ENCODER_READY"


def windows_tools(directory):
    manifest = directory / "windows-tools.json"
    if not manifest.exists():
        return None
    try:
        paths = json.loads(manifest.read_text(encoding="utf-8"))
        for key in ("ssh", "ffmpeg"):
            path = Path(paths[key])
            if not path.is_absolute() or not path.is_file():
                raise ValueError(key)
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise ValueError("The installed encoder tools have moved or are unavailable. Run the Windows installer again.") from error
    return paths


def station_login():
    config = (Path(os.environ["LOCALAPPDATA"]) / "L8Nite TX" if sys.platform == "win32"
              else Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "l8nite-tx")
    settings = config / "ssh-login.txt"
    saved = settings.read_text(encoding="utf-8").strip() if settings.is_file() else ""
    prompt = "Station SSH login (user@server)"
    value = input(f"{prompt} [{saved}]: " if saved else prompt + ": ").strip() or saved
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*", value):
        raise ValueError("Enter the SSH username and hostname or IPv4 address, for example operator@radio.example.com.")
    return value, settings


def run():
    tools = windows_tools(APP_DIR) if sys.platform == "win32" else None
    environment = os.environ.copy()
    if tools:
        environment["L8NITE_FFMPEG"] = tools["ffmpeg"]
    elif sys.platform == "win32":
        # Older installs can have a WinGet link before Explorer sees the new PATH.
        links = Path(os.environ["LOCALAPPDATA"]) / "Microsoft" / "WinGet" / "Links"
        environment["PATH"] = os.pathsep.join((os.environ.get("PATH", ""), str(links)))
    login, settings = station_login()
    print(f"Opening studio tunnel to {login}.", flush=True)
    # SSH reads login prompts from the terminal. Its separate stdin pipe lets
    # us end only this session when capture stops, also on Windows OpenSSH.
    command = [tools["ssh"] if tools else "ssh", "-T", "-o", "StrictHostKeyChecking=ask", "-o", "ExitOnForwardFailure=yes",
               "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
               "-L", "127.0.0.1:8005:127.0.0.1:8005", login, f"echo {READY} && cat >/dev/null"]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as tunnel:
        try:
            for line in tunnel.stdout:
                if line.strip() == READY.encode("ascii"):
                    break
            else:
                raise ValueError("Could not open the studio tunnel. Check the SSH login and that local port 8005 is available.")
            settings.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            settings.write_text(login + "\n", encoding="utf-8")
            subprocess.run([sys.executable, str(APP_DIR / "line-in-encoder.py")], check=True, env=environment)
        finally:
            tunnel.stdin.close()
            try:
                tunnel.wait(timeout=3)
            except subprocess.TimeoutExpired:
                tunnel.kill()


if __name__ == "__main__":
    try:
        run()
    except KeyboardInterrupt:
        print("\nEncoder stopped.")
    except (EOFError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Encoder stopped: {error}", file=sys.stderr)
        if sys.stdin.isatty():
            input("Press Enter to close.")
        sys.exit(1)
