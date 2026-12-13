"""Regression checks for the Windows Start menu launch environment."""
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


source = Path(__file__).resolve().parents[1] / "public/assets/launch-line-in.py"
spec = importlib.util.spec_from_file_location("launcher", source)
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class InstalledTools(unittest.TestCase):
    def test_launch_uses_tools_selected_by_setup(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / "Installed tools"
            app.mkdir()
            paths = {key: str(app / (key + ".exe")) for key in ("ffmpeg", "ssh")}
            for exe in paths.values():
                Path(exe).touch()
            (app / "windows-tools.json").write_text(json.dumps(paths), encoding="utf-8")
            with patch.object(launcher, "APP_DIR", app), patch.object(launcher.sys, "platform", "win32"), \
                 patch.object(launcher, "station_login", return_value=("user@test", app / "settings")), \
                 patch.object(launcher.subprocess, "Popen") as popen, patch.object(launcher.subprocess, "run") as run:
                tunnel = popen.return_value.__enter__.return_value
                tunnel.stdout = io.BytesIO((launcher.READY + "\n").encode())
                launcher.run()
                self.assertEqual(popen.call_args.args[0][0], paths["ssh"])
                self.assertEqual(run.call_args.kwargs["env"]["L8NITE_FFMPEG"], paths["ffmpeg"])
                tunnel.stdin.close.assert_called_once()

    def test_missing_and_stale_installations(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp)
            self.assertIsNone(launcher.windows_tools(app))
            (app / "windows-tools.json").write_text('{"ssh":"missing.exe"}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Run the Windows installer again"):
                launcher.windows_tools(app)


if __name__ == "__main__":
    unittest.main()
