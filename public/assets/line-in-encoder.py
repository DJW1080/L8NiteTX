"""Send a Windows or Linux PC recording input through the station's studio tunnel."""
import base64
import getpass
import http.client
import json
import os
import queue
import re
import select
import shutil
import socket
import subprocess
import sys
import threading
import time


FFMPEG = os.environ.get("L8NITE_FFMPEG") or "ffmpeg"
START_TIMEOUT = 8
CAPTURE_TIMEOUT = 3


class SourceLoginRejected(ValueError):
    pass


def windows_inputs(listing):
    devices = []
    lines = listing.splitlines()
    for index, line in enumerate(lines):
        device = re.search(r'"(.+)" \(([^)]+)\)$', line.rstrip())
        if not device or "audio" not in device.group(2).split(", "):
            continue
        label = device.group(1)
        # DirectShow may give several physical inputs the same friendly name.
        next_line = lines[index + 1] if index + 1 < len(lines) else ""
        alternative = re.search(r'Alternative name "(.+)"$', next_line.rstrip())
        identifier = alternative.group(1) if alternative else label
        devices.append((label, ["-f", "dshow", "-i", "audio=" + identifier]))
    return devices


def inputs():
    if sys.platform == "win32":
        listing = subprocess.run(
            [FFMPEG, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
            capture_output=True, encoding="utf-8", errors="replace",
        )
        return windows_inputs(listing.stderr)
    if sys.platform.startswith("linux"):
        devices = subprocess.check_output(["pactl", "--format=json", "list", "sources"], text=True)
        return [(device["description"], ["-f", "pulse", "-i", device["name"]])
                for device in json.loads(devices) if not device["name"].endswith(".monitor")]
    raise ValueError("This encoder supports Windows and Linux.")


class Capture:
    """Read the FFmpeg pipe off the main thread, including on Windows."""

    def __init__(self, encoder):
        self.encoder = encoder
        self.packets = queue.Queue(maxsize=8)
        self.stopping = threading.Event()
        self.reader = threading.Thread(target=self._pump, daemon=True)
        self.reader.start()

    def _pump(self):
        while not self.stopping.is_set():
            try:
                packet = self.encoder.stdout.read1(8192)
            except OSError:
                packet = b""
            while not self.stopping.is_set():
                try:
                    self.packets.put(packet, timeout=0.1)
                    break
                except queue.Full:
                    continue
            if not packet:
                return

    def read(self, relay=None):
        first = relay is None
        deadline = time.monotonic() + (START_TIMEOUT if first else CAPTURE_TIMEOUT)
        data = bytearray()
        while True:
            if relay is not None:
                readable, _, errors = select.select([relay], [], [relay], 0)
                if errors or (readable and not relay.recv(4096)):
                    raise ConnectionError("Studio closed the input.")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError("Audio capture stalled. Check the input device and restart the encoder.")
            try:
                packet = self.packets.get(timeout=min(0.1, remaining))
            except queue.Empty:
                continue
            if not packet:
                return b""
            data.extend(packet)
            if not first:
                return data
            if len(data) >= 4096:
                # The pipe has no ID3 or Xing tags. Verify consecutive MPEG-1
                # Layer III frames at the configured 320 kbps and 44.1 kHz.
                frame = 144 * 320000 // 44100 + ((data[2] >> 1) & 1)
                for offset in (0, frame):
                    if data[offset:offset+2] != b"\xff\xfb" or data[offset+2] & 0xfc != 0xe0:
                        return b""
                return data

    def stop(self):
        self.stopping.set()
        if self.encoder.poll() is None:
            self.encoder.kill()
        self.reader.join(timeout=2)


def broadcast(capture, password, port=8005):
    command = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", *capture,
               "-vn", "-ac", "2", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "320k",
               "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "-flush_packets", "1", "pipe:1"]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as encoder:
        audio = Capture(encoder)
        try:
            first = audio.read()
            if not first:
                raise ValueError("No audio was captured. Check the selected input in your sound settings.")
            with socket.create_connection(("127.0.0.1", port), timeout=8) as relay:
                token = base64.b64encode(("source:" + password).encode()).decode()
                relay.sendall(("SOURCE /studio HTTP/1.0\r\nAuthorization: Basic " + token +
                               "\r\nContent-Type: audio/mpeg\r\n\r\n").encode("ascii"))
                response = http.client.HTTPResponse(relay)
                try:
                    response.begin()
                    if response.status == 401:
                        raise SourceLoginRejected("HTTP 401: the studio rejected the encoder source password.")
                    if response.status == 403 and "mount" in response.reason.lower():
                        raise ValueError("HTTP 403: another encoder is connected to /studio. Release it before starting this input.")
                    if response.status != 200:
                        raise ValueError(f"Studio declined the input (HTTP {response.status}).")
                    try:
                        relay.settimeout(CAPTURE_TIMEOUT)
                        relay.sendall(first)
                        print("Sending line-in to /studio. Press Ctrl+C to stop.", flush=True)
                        while chunk := audio.read(relay):
                            relay.sendall(chunk)
                    except (ConnectionError, socket.timeout) as error:
                        raise ValueError("The studio connection closed. Check the SSH tunnel and whether another encoder is using /studio.") from error
                finally:
                    response.close()
            if encoder.wait(timeout=2):
                raise ValueError("Audio capture stopped. Check the input device.")
        finally:
            audio.stop()


def main():
    if not shutil.which(FFMPEG):
        raise ValueError("Install FFmpeg and add it to PATH before starting the encoder.")
    sources = inputs()
    if not sources:
        raise ValueError("No recording inputs found. Enable line-in or connect a USB audio interface.")
    for index, (label, _) in enumerate(sources, 1):
        print(f"{index}. {label}")
    selection = input("Choose the line-in or USB recording input: ").strip()
    if not selection.isdecimal() or not 1 <= int(selection) <= len(sources):
        raise ValueError("Invalid input selection.")
    label, capture = sources[int(selection) - 1]
    if input(f"Broadcast {label} in place of the playlist? [y/N] ").strip().lower() != "y":
        return
    print("Use the encoder password for /studio from /etc/l8nite-tx/studio on the station server.")
    while True:
        password = getpass.getpass("Encoder source password (Enter to cancel): ")
        if not password:
            return
        try:
            broadcast(capture, password)
            return
        except SourceLoginRejected as error:
            print(error, file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nEncoder stopped.")
    except (OSError, ValueError, subprocess.SubprocessError, EOFError, http.client.HTTPException) as error:
        sys.exit(f"Encoder stopped: {error}")
