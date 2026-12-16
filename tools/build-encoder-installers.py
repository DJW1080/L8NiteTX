"""Build the self-contained desktop encoder installers served by the studio."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ASSETS = Path(__file__).resolve().parents[1] / "public" / "assets"
PACKAGE = "l8nite-line-in-encoder"


HELPERS = ("line-in-encoder.py", "launch-line-in.py")


def build_windows():
    template = Path(__file__).with_name("install-encoder-windows.cmd.in").read_text(encoding="utf-8")
    # Keep the helpers readable after the batch script's exit. Setup extracts
    # only lines with an exact filename prefix, without evaluating their text.
    lines = template.splitlines()
    for name in HELPERS:
        lines.extend(f":: {name} {line}" for line in (ASSETS / name).read_text(encoding="utf-8").splitlines())
    (ASSETS / "install-encoder-windows.cmd").write_bytes(("\r\n".join(lines) + "\r\n").encode("utf-8"))


def build_mint():
    with tempfile.TemporaryDirectory() as staging:
        root = Path(staging) / "package"
        control = root / "DEBIAN"
        control.mkdir(parents=True)
        (control / "control").write_text(
            f"Package: {PACKAGE}\nVersion: 1.0.3\nSection: sound\nPriority: optional\n"
            "Architecture: all\nMaintainer: L8Nite TX <operator@localhost>\n"
            "Depends: python3 (>= 3.8), ffmpeg, pulseaudio-utils, openssh-client\n"
            "Description: Broadcast a PC recording input to L8Nite TX\n"
            " Capture line-in audio on Linux Mint and send it through the studio SSH tunnel.\n"
        )
        guard = control / "preinst"
        guard.write_text(
            '#!/bin/sh\nset -eu\ncase "$1" in install|upgrade)\n'
            '  . /etc/os-release\n'
            '  if [ "${ID:-}" != linuxmint ]; then\n'
            '    echo "The L8Nite TX desktop encoder requires Linux Mint." >&2\n'
            '    exit 1\n  fi\n;;\nesac\n'
        )
        guard.chmod(0o755)
        app = root / "usr/share" / PACKAGE
        app.mkdir(parents=True)
        for name in HELPERS:
            shutil.copyfile(ASSETS / name, app / name)
        menu = root / "usr/share/applications"
        menu.mkdir()
        (menu / "l8nite-line-in.desktop").write_text(
            "[Desktop Entry]\nType=Application\nName=L8Nite TX Line-In Encoder\n"
            "Comment=Broadcast a recording input to L8Nite TX\n"
            f"Exec=/usr/bin/python3 /usr/share/{PACKAGE}/launch-line-in.py\n"
            "Terminal=true\nIcon=audio-input-microphone\nCategories=AudioVideo;Audio;\n"
        )
        # Build before replacing the asset, so a failed build preserves the last download.
        result = Path(staging) / f"{PACKAGE}.deb"
        subprocess.run(["dpkg-deb", "--root-owner-group", "--build", str(root), str(result)],
                       check=True, env={**os.environ, "SOURCE_DATE_EPOCH": "1704067200"})
        shutil.copyfile(result, ASSETS / result.name)


if __name__ == "__main__":
    os.umask(0o022)
    build_windows()
    build_mint()
