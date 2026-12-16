"""Run with python3 -B tests/line_in_encoder.py."""
import base64
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import io
from pathlib import Path
import socket
import subprocess
import sys
import time
import tempfile
import unittest
from unittest.mock import patch


source = Path(__file__).resolve().parents[1] / "public/assets/line-in-encoder.py"
spec = importlib.util.spec_from_file_location("encoder", source)
encoder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(encoder)


class DesktopEncoder(unittest.TestCase):
    def test_no_studio_connection_for_empty_truncated_or_header_only_audio(self):
        spawn = subprocess.Popen
        for data in (b'', b'ID3' + bytes(42), b'\xff\xfb\xe0\x64' + bytes(1040), b'ID3' + bytes(8192)):
            def capture(*args, **kwargs):
                return spawn([sys.executable, "-c", "import sys; sys.stdout.buffer.write(" + repr(data) + ")"],
                             stdout=subprocess.PIPE)
            with self.subTest(size=len(data)), patch.object(encoder.subprocess, "Popen", capture), \
                    patch.object(encoder.socket, "create_connection", side_effect=AssertionError("connected before audio")) as connect:
                with self.assertRaisesRegex(ValueError, "No audio"):
                    encoder.broadcast([], "test")
                connect.assert_not_called()

    def test_stall_before_and_after_join_disconnect_and_interrupt(self):
        spawn = subprocess.Popen
        for mode, message in [("startup", "stalled"), ("midstream", "stalled"),
                              ("closed", "connection closed"), ("interrupt", None)]:
            client, server = socket.socketpair()
            child = None

            def capture(*args, **kwargs):
                nonlocal child
                command = "import os,time; "
                if mode != "startup":
                    command += r"os.write(1,(b'\xff\xfb\xe0\x64'+bytes(1040))*4); "
                child = spawn([sys.executable, "-c", command + "time.sleep(10)"], stdout=subprocess.PIPE)
                return child

            with self.subTest(mode=mode), server, client, patch.object(encoder.subprocess, "Popen", capture), \
                    patch.object(encoder, "START_TIMEOUT", 0.5), patch.object(encoder, "CAPTURE_TIMEOUT", 0.5), \
                    patch.object(encoder.socket, "create_connection", return_value=client) as connect, \
                    patch("sys.stdout", new_callable=io.StringIO) as log:
                server.sendall(b"HTTP/1.0 200 OK\r\n\r\n")
                if mode == "closed":
                    server.shutdown(socket.SHUT_WR)
                start = time.monotonic()
                if mode == "interrupt":
                    with patch.object(encoder.select, "select", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                        encoder.broadcast([], "test")
                else:
                    with self.assertRaisesRegex(ValueError, message):
                        encoder.broadcast([], "test")
                self.assertLess(time.monotonic() - start, 3)
                self.assertIsNotNone(child.poll())
                self.assertEqual("Sending" in log.getvalue(), mode != "startup")
                if mode == "startup":
                    connect.assert_not_called()

    def test_bundled_installers_match_the_studio_encoder(self):
        batch = (source.parent / "install-encoder-windows.cmd").read_text(encoding="utf-8").splitlines()
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["dpkg-deb", "-x", str(source.parent / "l8nite-line-in-encoder.deb"), tmp], check=True)
            for path in [source, source.with_name("launch-line-in.py")]:
                prefix = ":: " + path.name + " "
                windows = [line[len(prefix):] for line in batch if line.startswith(prefix)]
                self.assertEqual(windows, path.read_text(encoding="utf-8").splitlines())
                self.assertEqual(path.read_bytes(), (Path(tmp) / "usr/share/l8nite-line-in-encoder" / path.name).read_bytes())

    def test_windows_capture_combo_device_and_duplicate_names(self):
        listing = """[dshow @ 1] "Camera" (video)
[dshow @ 1]   Alternative name "@camera"
[dshow @ 1] "USB input" (video, audio)
[dshow @ 1]   Alternative name "@first"
[dshow @ 1] "USB input" (audio)
[dshow @ 1]   Alternative name "@second"
[dshow @ 1] "Line In" (audio)
"""
        with patch.object(encoder.sys, "platform", "win32"), patch.object(encoder, "FFMPEG", r"C:\tools\ffmpeg.exe"), \
             patch.object(encoder.subprocess, "run") as probe:
            probe.return_value.stderr = listing
            devices = encoder.inputs()
            self.assertEqual(probe.call_args.args[0][0], r"C:\tools\ffmpeg.exe")
        self.assertEqual([(label, args[-1]) for label, args in devices], [
            ("USB input", "audio=@first"), ("USB input", "audio=@second"), ("Line In", "audio=Line In")
        ])

    def test_source_login_retry_preserves_selected_input(self):
        capture = ["-f", "dshow", "-i", "audio=@first"]
        with patch.object(encoder.shutil, "which", return_value="ffmpeg"), \
             patch.object(encoder, "inputs", return_value=[("Line In", capture)]) as devices, \
             patch("builtins.input", side_effect=["1", "y"]), \
             patch.object(encoder.getpass, "getpass", side_effect=["typo", "correct"]), \
             patch.object(encoder, "broadcast", side_effect=[encoder.SourceLoginRejected("HTTP 401"), None]) as send, \
             patch("sys.stderr", new_callable=io.StringIO), patch("sys.stdout", new_callable=io.StringIO):
            encoder.main()
        devices.assert_called_once()
        self.assertEqual([call.args for call in send.call_args_list], [(capture, "typo"), (capture, "correct")])

    def test_real_capture_source_handshake_and_audio(self):
        capture = ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.3"]
        for status, error in [("401 Unauthorized", encoder.SourceLoginRejected),
                              ("403 Mountpoint already taken", ValueError), ("200 OK", None)]:
            client, server = socket.socketpair()
            with self.subTest(status=status), server, client:
                server.settimeout(3)
                server.sendall(f"HTTP/1.0 {status}\r\n\r\n".encode("ascii"))
                with patch.object(encoder.socket, "create_connection", return_value=client):
                    if error:
                        with self.assertRaisesRegex(error, "HTTP " + status[:3]):
                            encoder.broadcast(capture, "test-source")
                    else:
                        encoder.broadcast(capture, "test-source")
                stream = server.makefile("rb")
                with stream:
                    header, payload = stream.read().split(b"\r\n\r\n", 1)
                token = base64.b64encode(b"source:test-source")
                self.assertIn(b"SOURCE /studio HTTP/1.0\r\nAuthorization: Basic " + token, header)
                if error:
                    self.assertEqual(payload, b"")
                else:
                    probe = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
                                                     "stream=codec_name,channels,sample_rate", "-of", "csv=p=0",
                                                     "-i", "pipe:0"], input=payload)
                    self.assertEqual(probe.strip(), b"mp3,44100,2")

    def test_continuous_silence_is_valid_audio(self):
        client, server = socket.socketpair()
        with server, client, patch.object(encoder.socket, "create_connection", return_value=client), \
                patch.object(encoder, "CAPTURE_TIMEOUT", 0.5), ThreadPoolExecutor(max_workers=1) as worker:
            server.sendall(b"HTTP/1.0 200 OK\r\n\r\n")
            server.settimeout(3)
            incoming = worker.submit(lambda: sum(len(b) for b in iter(lambda: server.recv(8192), b"")))
            encoder.broadcast(["-re", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo:d=1.2"], "test")
            self.assertGreater(incoming.result(), 4096)


if __name__ == "__main__":
    unittest.main()
