"""Run against the installed Liquidsoap and FFmpeg with a private loopback Icecast sink."""
import array
import base64
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from uuid import uuid4
from unittest.mock import patch
from urllib.request import Request, urlopen


class SourceCues(unittest.TestCase):
    def test_track_changes_land_on_the_encoded_stereo_samples(self):
        station = Path(__file__).resolve().parents[1] / 'deploy/station.liq'
        with tempfile.TemporaryDirectory() as root, socket.socket() as sink, socket.socket() as harbor:
            root = Path(root)
            for name in ['music', 'playlists', 'state', 'credentials']:
                (root / name).mkdir()
            for name in ['icecast-source', 'microphone', 'studio']:
                (root / 'credentials' / name).write_text('test')
            # Each file deliberately finishes in the middle of a Liquidsoap frame.
            for title, level, samples in [('Alpha', '0.21', 48533), ('Beta', '0.41', 103799), ('Gamma', '0.61', 126007)]:
                subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'aevalsrc={level}:s=44100',
                                '-af', f'atrim=end_sample={samples}', '-metadata', 'title=' + title,
                                '-metadata', 'artist=Fixture', '-c:a', 'flac', str(root / 'music' / (title + '.flac'))], check=True)
            active_file = root / 'playlists/active.json'
            original = dict(id=str(uuid4()), revision=str(uuid4()), repeat=True,
                            tracks=[str(root / 'music' / (name + '.flac')) for name in ['Alpha', 'Beta']])
            active_file.write_text(json.dumps(original))
            sink.bind(('127.0.0.1', 0))
            sink.listen(1)
            sink.settimeout(.25)
            harbor.bind(('127.0.0.1', 0))
            harbor_port = harbor.getsockname()[1]
            harbor.close()
            control = root / 'control.sock'
            spec = importlib.util.spec_from_file_location('feed', station.with_name('check-feed.py'))
            feed = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(feed)
            feed.CONTROL_SOCKET = str(control)
            self.enterContext(patch.object(feed.Endpoint, 'json', return_value={
                'icestats': {'source': {'listenurl': 'http://local/studio.ogg'}}}))
            config = station.read_text().replace('/var/lib/l8nite-tx', str(root)).replace('/run/l8nite-tx/control.sock', str(control))
            config = config.replace('port=8018', f'port={sink.getsockname()[1]}').replace('port=8005', f'port={harbor_port}')
            # Expire at the commit boundary, after staging removal of the stop marker.
            off_air = root / 'state/off-air'
            expire_marker = root / 'expire-at-commit'
            config = config.replace('at = time()\n      at >= ticket.deadline',
                f'at = if file.exists("{expire_marker}") and not file.exists(off_air) then ticket.deadline else time() end\n      at >= ticket.deadline')
            # Hold the next cycle between the callback and the background queue.
            delay_repeat = root / 'delay-repeat'
            fetching_repeat = root / 'fetching-repeat'
            config = config.replace('pending_repeat := request.id(track)',
                f'''pending_repeat := request.id(track)
        if file.exists("{delay_repeat}") then
          file.touch("{fetching_repeat}")
          thread.pause(0.4)
        end''')
            self.assertIn(str(expire_marker), config)
            self.assertIn(str(fetching_repeat), config)
            # Exercise error cleanup at the queue boundary, after validation.
            fail_queue = root / 'fail-queue'
            config = config.replace('replace_ordered_queue(prepared)', f'''if file.exists("{fail_queue}") then
          error.raise(error.not_found, "fixture queue error")
        end
        replace_ordered_queue(prepared)''')
            self.assertIn(str(fail_queue), config)
            config = config.replace('def rec prepare_ordered', 'last_probe = ref((null() : request?))\ndef rec prepare_ordered')
            config = config.replace('probe = request.create(first)', 'probe = request.create(first)\n      last_probe := null(probe)')
            config += '\nserver.register(namespace="fixture", "probe", fun (_) -> request.status(null.get(last_probe())))\n'
            config += '''
server.register(namespace="fixture", "wrap", fun (_) ->
  json.stringify(list.exists(fun (track) -> request.id(track) == pending_repeat(), ordered.queue())))
'''
            config += '\nserver.register(namespace="fixture", "library", fun (_) -> json.stringify(known_entries()))\n'
            (root / 'station.liq').write_text(config)
            streams = []
            finished = threading.Event()

            def capture():
                while not finished.is_set():
                    try:
                        client, _ = sink.accept()
                    except TimeoutError:
                        continue
                    with client, client.makefile('rb') as data:
                        self.assertTrue(data.readline().startswith(b'SOURCE /studio.ogg '))
                        while data.readline().strip():
                            pass
                        streams.append(bytearray())
                        client.sendall(b'HTTP/1.0 200 OK\r\n\r\n')
                        while chunk := data.read1(4096):
                            streams[-1].extend(chunk)

            def command(name):
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(2)
                    client.connect(str(control))
                    client.sendall(name.encode() + b'\n')
                    result = bytearray()
                    while b'\nEND' not in result:
                        part = client.recv(8192)
                        if not part:
                            raise ConnectionError('control socket closed')
                        result.extend(part)
                    return result.split(b'\nEND')[0].strip()

            def schedule(revision, deadline):
                return command('tx.scheduled_start ' + json.dumps(dict(revision=revision, deadline=deadline)))

            capture_thread = threading.Thread(target=capture, daemon=True)
            capture_thread.start()
            args = [os.environ.get('LIQUIDSOAP', 'liquidsoap')]
            if os.getenv('LIQUIDSOAP_STDLIB'):
                args.extend(['--stdlib', os.environ['LIQUIDSOAP_STDLIB']])
            env = {**os.environ, 'CREDENTIALS_DIRECTORY': str(root / 'credentials'), 'XDG_CACHE_HOME': str(root / 'cache')}
            with (root / 'source.log').open('wb') as log:
                process = subprocess.Popen([*args, str(root / 'station.liq')], stdout=log, stderr=log, env=env)
                def snapshot(predicate, timeout):
                    deadline = time.monotonic() + timeout
                    while time.monotonic() < deadline:
                        if process.poll() is not None:
                            self.fail((root / 'source.log').read_text()[-2500:])
                        if control.exists():
                            state = json.loads(command('tx.cues'))
                            if state and predicate(state['cues']):
                                return state
                        time.sleep(.1)
                    self.fail('Timed out waiting for the source cue: ' + (root / 'source.log').read_text()[-1500:])

                def await_input(expected):
                    deadline = time.monotonic() + 6
                    while time.monotonic() < deadline:
                        if command('tx.inputs') == expected:
                            if expected == b'idle':
                                self.assertEqual(feed.preflight(restarting=True), 'on-air')
                            else:
                                with self.assertRaises(feed.ProbeError):
                                    feed.preflight(restarting=True)
                                with self.assertRaises(feed.ProbeError):
                                    feed.require_idle_inputs(recovery=True)
                            return
                        time.sleep(.05)
                    self.fail('Missing input status: ' + repr(expected))

                try:
                    state = snapshot(lambda rows: len({r['sample'] for r in rows}) >= 5, 90)
                    self.assertEqual(command('tx.inputs'), b'idle')
                    # Reopening the Icecast source would strand active mobile listeners.
                    def handover(title, previous, timeout=5):
                        current = snapshot(lambda rows: len(streams) != 1 or (
                            rows and rows[0]['title'] == title and rows[0]['sample'] > previous['sample']), timeout)
                        self.assertEqual(len(streams), 1, 'Icecast reconnected during playlist switch')
                        self.assertEqual(current['session'], state['session'])
                        self.assertEqual(current['zero'], state['zero'])
                        return current['cues'][0]

                    scheduled_file = root / 'playlists/scheduled.json'
                    scheduled = dict(id=str(uuid4()), revision=str(uuid4()), repeat=True,
                                     tracks=[str(root / 'music/Gamma.flac')])
                    scheduled_file.write_text(json.dumps(scheduled))
                    self.assertEqual(schedule(scheduled['revision'], int(time.time()) + 30), b'ok')
                    gamma = handover('Gamma', state['cues'][0])
                    self.assertEqual(command('tx.playlist'), b'ok')  # Restore the original file manually.
                    alpha = handover('Alpha', gamma)

                    # Stale manual selections cannot load another operator's
                    # candidate. A repeat-only update leaves the queue playing.
                    def select(candidate):
                        return command('tx.manual_selection ' + json.dumps({
                            field: candidate[field] for field in ('id', 'revision', 'repeat')}))
                    no_repeat = {**original, 'repeat': False}
                    scheduled_file.write_text(json.dumps(no_repeat))
                    self.assertEqual(select(original), b'invalid')
                    self.assertEqual(select({**no_repeat, 'revision': str(uuid4())}), b'invalid')
                    self.assertEqual(select(no_repeat), b'ok')
                    self.assertFalse(json.loads(command('tx.selection'))['repeat'])
                    self.assertEqual(json.loads(active_file.read_text()), original)
                    scheduled_file.write_text(json.dumps(original))
                    self.assertEqual(select(original), b'ok')
                    missing = {**scheduled, 'tracks': [str(root / 'music/Missing.flac'), str(root / 'music')]}
                    scheduled_file.write_text(json.dumps(missing))
                    self.assertEqual(select(missing), b'invalid')
                    self.assertEqual(schedule(missing['revision'], int(time.time()) + 30), b'invalid')
                    active_file.write_text(json.dumps(missing))
                    self.assertEqual(command('tx.playlist'), b'invalid')
                    # A file may still exist after an incomplete manual import.
                    damaged = root / 'playlists/broken.mp3'
                    damaged.write_bytes(b'corrupt file')
                    scheduled_file.write_text(json.dumps({**scheduled, 'tracks': [str(damaged)]}))
                    self.assertEqual(schedule(scheduled['revision'], int(time.time()) + 30), b'invalid')
                    self.assertEqual(command('fixture.probe'), b'destroyed')
                    scheduled_file.unlink()
                    self.assertEqual(command('tx.status'), b'rotation')
                    active_file.write_text(json.dumps(original))
                    self.assertEqual(json.loads(command('tx.selection'))['id'], original['id'])
                    beta = handover('Beta', alpha)
                    self.assertEqual(beta['sample'] - alpha['sample'], 48533)
                    self.assertFalse(beta['studio'])

                    with subprocess.Popen(['ffmpeg', '-v', 'error', '-nostdin', '-re', '-f', 'lavfi', '-i',
                            'sine=r=44100', '-c:a', 'libmp3lame', '-content_type', 'audio/mpeg',
                            '-f', 'mp3', f'icecast://source:test@127.0.0.1:{harbor_port}/studio'],
                            stdin=subprocess.DEVNULL, stderr=log) as dj:
                        try:
                            await_input(b'studio')
                            # A connected DJ is already protected while the music
                            # is still playing during the three-second prebuffer.
                            self.assertEqual(command('tx.status'), b'rotation')
                            live = snapshot(lambda rows: rows and rows[0]['path'] is None and rows[0]['title'] is None, 12)
                            self.assertTrue(live['cues'][0]['studio'])
                            self.assertTrue(json.loads(command('tx.now'))['studio'])
                            def set_title(title):
                                uri = f'http://127.0.0.1:{harbor_port}/admin/metadata?mount=/studio&mode=updinfo&song={title}'
                                auth = base64.b64encode(b'source:test').decode()
                                with urlopen(Request(uri, headers={'Authorization': 'Basic ' + auth}), timeout=2) as reply:
                                    self.assertEqual(reply.status, 200)
                                return snapshot(lambda rows: rows and rows[0]['title'] == title, 10)
                            one = set_title('DJ-One')['cues'][0]
                            self.assertTrue(one['studio'])
                            time.sleep(.3)
                            two = set_title('DJ-Two')['cues']
                            self.assertGreater(two[0]['sample'], one['sample'])
                            self.assertTrue(any(r['sample'] == one['sample'] and r['title'] == 'DJ-One' for r in two))
                            history = json.loads(command('tx.cues history'))[-1]
                            self.assertEqual(history['session'], state['session'])
                            self.assertEqual(history['zero'], state['zero'])
                            self.assertEqual(history['cues'][0]['sample'], two[0]['sample'])
                            self.assertIsNone(history['closedAt'])
                            scheduled_file.write_text(json.dumps(scheduled))
                            self.assertEqual(select(scheduled), b'ok')
                            time.sleep(.7)  # The DJ outlasts the normal handover window.
                            self.assertEqual(command('tx.status'), b'studio')
                        finally:
                            dj.terminate()
                    resumed = handover('Gamma', two[0], timeout=12)
                    scheduled_file.unlink()
                    self.assertEqual(command('tx.playlist'), b'ok')
                    handover('Alpha', resumed)
                    # Wait for an Ogg page past the hand-back before stopping the
                    # encoder. A cue can precede its packet by several FLAC blocks.
                    deadline = time.monotonic() + 6
                    while time.monotonic() < deadline:
                        page = streams[0].rfind(b'OggS\x00')
                        if page >= 0 and int.from_bytes(streams[0][page+6:page+14], 'little', signed=True) > resumed['sample'] - state['zero']:
                            break
                        time.sleep(.05)
                    self.assertEqual(command('tx.stop'), b'ok')
                    deadline = time.monotonic() + 6
                    while time.monotonic() < deadline:
                        closed = json.loads(command('tx.cues history'))[-1]
                        if closed['closedAt'] is not None:
                            break
                        time.sleep(.1)
                    self.assertGreater(closed['closedAt'], history['session'])
                    self.assertEqual(closed['session'], history['session'])
                    self.assertTrue(any(row['title'] == 'DJ-Two' for row in closed['cues']))

                    def studio_state():
                        # Read the same control responses and reconcile rotation through the production JS adapter.
                        script = """
                          import { createOperations } from './admin/operations.mjs';
                          const root = process.argv[1];
                          const ops = createOperations({ libraryPath: root + '/music', controlSocket: root + '/control.sock' });
                          console.log(JSON.stringify({ ...await ops.playlists.list(), rotationConfirmed: await ops.reconcileRotation() }));
                        """
                        return json.loads(subprocess.check_output(['node', '--input-type=module', '-e', script, str(root)],
                                                                  cwd=station.parents[1], timeout=10))

                    def public_selection(state):
                        return {key: state[key] for key in ('id', 'revision', 'repeat')}

                    self.assertEqual(json.loads(command('tx.selection')), public_selection(original))
                    replacement = {**original, 'id': str(uuid4()), 'revision': str(uuid4()), 'repeat': False}
                    active_file.write_text(json.dumps(replacement))
                    self.assertEqual(command('tx.playlist'), b'ok')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(replacement))
                    active_file.write_text('{')
                    self.assertEqual(command('tx.playlist'), b'invalid')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(replacement))

                    active_file.write_text(json.dumps(original))
                    extra = root / 'music/Extra.flac'
                    extra.write_bytes((root / 'music/Alpha.flac').read_bytes())
                    pending = studio_state()
                    self.assertEqual((pending['activePlaylistId'], pending['requestedPlaylistId'], pending['autoRepeat'],
                                      pending['selectionStatus']), (replacement['id'], original['id'], False, 'unconfirmed'))
                    self.assertTrue(pending['rotationConfirmed'])
                    self.assertIn(str(extra), json.loads(command('fixture.library')))
                    self.assertEqual(command('tx.playlist'), b'ok')
                    extra.unlink()
                    self.assertEqual(command('tx.sync_library'), b'ok')
                    self.assertNotIn(str(extra), json.loads(command('fixture.library')))
                    restored = studio_state()
                    self.assertTrue(restored['rotationConfirmed'])
                    self.assertEqual((restored['activePlaylistId'], restored['requestedPlaylistId'], restored['autoRepeat'],
                                      restored['selectionStatus']), (original['id'], original['id'], True, 'confirmed'))
                    candidate = {**replacement, 'revision': str(uuid4())}
                    scheduled_file.write_text(json.dumps(candidate))

                    self.assertEqual(schedule(candidate['revision'], int(time.time()) - 1), b'expired')
                    self.assertEqual(schedule(str(uuid4()), int(time.time()) + 30), b'invalid')
                    scheduled_file.write_text(json.dumps({**candidate, 'revision': ''}))
                    self.assertEqual(schedule('', int(time.time()) + 30), b'invalid')
                    scheduled_file.write_text(json.dumps(candidate))
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(original))
                    self.assertEqual(command('tx.status'), b'stopped')
                    self.assertTrue(off_air.is_file())
                    expire_marker.touch()
                    self.assertEqual(schedule(candidate['revision'], int(time.time()) + 30), b'expired')
                    self.assertEqual(command('tx.status'), b'stopped')
                    self.assertEqual(len(streams), 1)
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(original))
                    self.assertTrue(off_air.is_file())
                    expire_marker.unlink()
                    self.assertEqual(command('fixture.probe'), b'destroyed')
                    fail_queue.touch()
                    self.assertEqual(schedule(candidate['revision'], int(time.time()) + 30), b'unconfirmed')
                    self.assertEqual(command('fixture.probe'), b'destroyed')
                    self.assertEqual(command('tx.status'), b'stopped')
                    self.assertTrue(off_air.is_file())
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(original))
                    fail_queue.unlink()
                    # A failed unlink must not report a successful start.
                    off_air.unlink()
                    off_air.mkdir()
                    self.assertNotEqual(command('tx.start'), b'ok')
                    self.assertNotEqual(schedule(candidate['revision'], int(time.time()) + 30), b'ok')
                    self.assertEqual(command('tx.status'), b'stopped')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(original))
                    off_air.rmdir()
                    off_air.touch()
                    self.assertEqual(schedule(candidate['revision'], int(time.time()) + 30), b'ok')
                    self.assertFalse(off_air.exists())
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(candidate))
                    self.assertNotEqual(command('tx.status'), b'stopped')
                    restarted = snapshot(lambda rows: bool(rows), 6)
                    self.assertNotEqual(restarted['session'], state['session'])
                    self.assertLessEqual(sum(r['sample'] <= restarted['zero'] for r in restarted['cues']), 1)
                    self.assertFalse(any(r['studio'] for r in restarted['cues']))
                    self.assertEqual(json.loads(command('tx.cues history'))[0], closed)
                    self.assertEqual(len(streams), 2)
                    await_input(b'idle')
                    with subprocess.Popen(['ffmpeg', '-nostdin', '-v', 'error', '-re', '-f', 'lavfi', '-i',
                            'sine=r=48000', '-ac', '1', '-c:a', 'pcm_s16le', '-content_type', 'audio/x-l8nite-talk',
                            '-f', 'wav', f'icecast://microphone:test@127.0.0.1:{harbor_port}/talk'],
                            stdin=subprocess.DEVNULL, stderr=log) as mic:
                        try:
                            await_input(b'microphone')
                            time.sleep(.6)
                            self.assertEqual(command('tx.inputs'), b'microphone')
                            self.assertEqual(command('tx.status'), b'rotation')
                        finally:
                            mic.terminate()
                    await_input(b'idle')

                    # Disable repeat during an in-flight wrap. The last track must
                    # finish once, leaving the selected source waiting, not shuffled.
                    delay_repeat.touch()
                    loop = {**scheduled, 'revision': str(uuid4())}
                    scheduled_file.write_text(json.dumps(loop))
                    self.assertEqual(select(loop), b'ok')
                    deadline = time.monotonic() + 4
                    while not fetching_repeat.exists() and time.monotonic() < deadline:
                        time.sleep(.02)
                    self.assertTrue(fetching_repeat.exists())
                    once = {**loop, 'repeat': False}
                    scheduled_file.write_text(json.dumps(once))
                    self.assertEqual(select(once), b'ok')
                    self.assertEqual(command('tx.status'), b'rotation')
                    delay_repeat.unlink()
                    time.sleep(3.2)
                    self.assertEqual(command('tx.status'), b'waiting')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(once))
                    self.assertFalse(off_air.exists())

                    # Wait until rotation actually resumes, then cancel the following
                    # cycle after its first request has reached the queue.
                    scheduled_file.write_text(json.dumps(loop))
                    self.assertEqual(select(loop), b'ok')
                    snapshot(lambda rows: rows and rows[0]['title'] == 'Gamma', 5)
                    deadline = time.monotonic() + 4
                    while command('fixture.wrap') != b'true' and time.monotonic() < deadline:
                        time.sleep(.05)
                    self.assertEqual(command('fixture.wrap'), b'true')
                    scheduled_file.write_text(json.dumps(once))
                    self.assertEqual(select(once), b'ok')
                    self.assertEqual(command('fixture.wrap'), b'false')
                    self.assertEqual(command('tx.status'), b'rotation')
                    time.sleep(3.2)
                    self.assertEqual(command('tx.status'), b'waiting')
                finally:
                    process.terminate()
                    process.wait(timeout=10)
                    finished.set()
                    capture_thread.join(timeout=3)
            decoded = subprocess.run(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ac', '2', 'pipe:1'],
                                     input=streams[0], capture_output=True, check=True)
            pcm = array.array('h', decoded.stdout)[::2]
            self.assertGreater(len(pcm), 230000)
            observed = [i for i in range(1, len(pcm)) if abs(pcm[i] - pcm[i-1]) > 2000]
            expected = sorted({r['sample'] - state['zero'] for r in state['cues'] if r['sample'] > state['zero']})
            self.assertEqual(observed[:3], expected[:3])
            self.assertEqual([expected[1] - expected[0], expected[2] - expected[1]], [103799, 48533])
            for cue in (gamma, alpha, beta, resumed):
                self.assertLess(cue['sample'] - state['zero'], len(pcm), cue['title'])
                self.assertIn(cue['sample'] - state['zero'], observed, cue['title'])


if __name__ == '__main__':
    unittest.main()
