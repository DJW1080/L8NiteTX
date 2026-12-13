"""Save just the files the installer can replace on an existing station."""

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path


def checksum_of(path):
    result = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            result.update(chunk)
    return result.hexdigest()


def file_identity(path):
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode):
        content = os.readlink(path)
    elif stat.S_ISREG(info.st_mode):
        content = checksum_of(path)
    else:
        raise ValueError(f"Unexpected file type in release snapshot: {path}")
    return [info.st_mode, info.st_uid, info.st_gid, content]


def retired_files(baseline, project, public, admin):
    if baseline is None or not baseline.is_file():
        return {}
    release = json.loads(baseline.read_text())
    if release.get("version") != 1 or release.get("root") != str(public):
        return {}
    retired = {}
    files = {f"public/{name}": key for name, key in release["public"].items()}
    files.update((name, key) for name, key in release["backend"].items() if name.startswith("admin/"))
    for name, checksum in files.items():
        tree, relative = name.split("/", 1)
        target = (public if tree == "public" else admin) / relative
        if (project / name).exists() or target != target.resolve() or not target.is_file():
            continue
        if not target.is_relative_to(public if tree == "public" else admin):
            raise ValueError("Invalid path in release manifest")
        if tree == "admin" and str(target) not in release["installed"]:
            continue
        if checksum_of(target) == checksum:
            retired[str(target)] = checksum
    return retired


def snapshot(directory, project, public, admin, paths, baseline=None):
    retired = retired_files(baseline, project, public, admin)
    paths.extend(map(Path, retired))
    for source, target in ((project / "public", public), (project / "admin", admin)):
        for file in source.rglob("*"):
            relative = file.relative_to(source)
            if source == project / "public" and relative.parts[:2] == ("assets", "audio"):
                continue
            if file.is_file():
                paths.append(target / relative)
    save_paths(directory, paths)
    (directory / "retired.json").write_text(json.dumps(retired))


def save_paths(directory, paths):
    paths = sorted(set(paths))
    if any(not p.is_absolute() or (p.exists() and not (p.is_file() or p.is_symlink())) for p in paths):
        raise ValueError("Unexpected install destination")
    existing = [str(p) for p in paths if os.path.lexists(p)]
    missing = [str(p) for p in paths if not os.path.lexists(p)]
    directory.mkdir(mode=0o700)
    if existing:
        subprocess.run(["cp", "-a", "--parents", "-t", str(directory), "--", *existing], check=True)
    identities = {}
    for name in existing:
        identities[name] = file_identity(Path(name))
        if identities[name] != file_identity(directory / name.lstrip("/")):
            raise ValueError(f"Could not verify the snapshot of {name}")
    (directory / "identities.json").write_text(json.dumps(identities))
    (directory / "manifest.json").write_text(json.dumps([existing, missing]))


def save_playlists(directory, playlists):
    """Capture the stopped studio's selection and its surviving immutable audio."""
    root = playlists / "playout"
    paths = [playlists / name for name in ("saved.json", "active.json", "scheduled.json", "switches.json")]
    directories = {}
    active = playlists / "active.json"
    if playlists.resolve() != playlists or any(path.is_symlink() for path in paths):
        raise ValueError("Unexpected link in studio playlist state")
    if active.exists():
        tracks = json.loads(active.read_text())["tracks"]
        if not isinstance(tracks, list) or len(tracks) > 100:
            raise ValueError("Invalid active playlist")
        for name in set(tracks):
            pin = Path(name)
            if not pin.is_relative_to(root):
                # Older selections can refer to the original library files.
                # Never copy, unlink or replace those originals during rollback.
                continue
            folder = pin.parent
            if (folder.parent != root or not re.fullmatch("[0-9a-f]{64}", folder.name)
                    or pin.resolve() != pin or pin.is_symlink()):
                raise ValueError(f"Invalid active playout path: {pin}")
            # Permanent deletes can leave a deliberately unavailable reference.
            if not pin.exists():
                continue
            if not pin.is_file() or checksum_of(pin) != folder.name:
                raise ValueError(f"Active playout copy differs from its recorded digest: {pin}")
            paths.append(pin)
            key = hashlib.sha256(pin.name.encode()).hexdigest()
            for marker in folder.glob(f".owner-{key}-*"):
                if not marker.is_file() or marker.is_symlink():
                    raise ValueError(f"Unexpected playout ownership record: {marker}")
                paths.append(marker)
            for parent in (root, folder):
                info = parent.stat()
                directories[str(parent)] = [stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid]
    save_paths(directory, paths)
    (directory / "playout-directories.json").write_text(json.dumps(directories))


def read_snapshot(directory, require_identities):
    existing, missing = json.loads((directory / "manifest.json").read_text())
    identities = {}
    identity_file = directory / "identities.json"
    # Operators can still restore pre-journal snapshots with the old command.
    if require_identities or identity_file.exists():
        identities = json.loads(identity_file.read_text())
        if set(identities) != set(existing):
            raise ValueError("File inventory and snapshot identities disagree")
        for name in existing:
            if file_identity(directory / name.lstrip("/")) != identities[name]:
                raise ValueError(f"Damaged rollback copy: {name}")
    return existing, missing, identities


def restore(directory, require_identities=False):
    existing, missing, identities = read_snapshot(directory, require_identities)
    inventory = directory / "playout-directories.json"
    if inventory.is_file():
        # Pruning removes empty digest directories too. Recreate them with the
        # original service ownership before putting verified recordings back.
        root = next((Path(path).parent / "playout" for path in existing if Path(path).name == "active.json"), None)
        for name, (mode, uid, gid) in json.loads(inventory.read_text()).items():
            folder = Path(name)
            if (folder.resolve() != folder or
                    not (folder == root or (folder.parent == root and re.fullmatch("[0-9a-f]{64}", folder.name))) or
                    not any(Path(path).is_relative_to(folder) for path in existing)):
                raise ValueError(f"Invalid playout directory: {name}")
            if not folder.exists():
                folder.mkdir(mode=0o700)
            # Recovery can itself be interrupted between mkdir and chown.
            info = folder.stat()
            if (info.st_uid, info.st_gid) != (uid, gid):
                os.chown(folder, uid, gid)
            if stat.S_IMODE(folder.stat().st_mode) != mode:
                folder.chmod(mode)
    for path in existing:
        subprocess.run(["cp", "-aT", "--remove-destination", "--", str(directory) + path, path], check=True)
    for path in missing:
        Path(path).unlink(missing_ok=True)
    for name, expected in identities.items():
        if file_identity(Path(name)) != expected:
            raise ValueError(f"Restored file differs: {name}")


if __name__ == "__main__":
    action, directory, *args = sys.argv[1:]
    if action == "save":
        baseline = None
        if args[:1] == ["--baseline"]:
            baseline, args = Path(args[1]), args[2:]
        project, public, admin, *paths = map(Path, args)
        snapshot(Path(directory), project, public, admin, paths, baseline)
    elif action == "retire":
        for name, checksum in json.loads((Path(directory) / "retired.json").read_text()).items():
            path = Path(name)
            if path == path.resolve() and path.is_file() and checksum_of(path) == checksum:
                path.unlink()
    elif action == "save-files":
        save_paths(Path(directory), list(map(Path, args)))
    elif action == "save-playlists":
        save_playlists(Path(directory), Path(args[0]))
    elif action == "verify":
        read_snapshot(Path(directory), require_identities=True)
    elif action in ("restore", "restore-verified"):
        restore(Path(directory), require_identities=action == "restore-verified")
    else:
        sys.exit("Unknown update-state operation.")
