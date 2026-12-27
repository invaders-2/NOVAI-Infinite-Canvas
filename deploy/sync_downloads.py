"""Publish verified stable Electron releases, independently per installer."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile

import yaml

TARGETS = {
    "mac": ("latest-mac.yml", "-arm64.dmg"),
    "win": ("latest.yml", ".exe"),
    "linux": ("latest-linux.yml", ".AppImage"),
    "deb": ("latest-linux.yml", "_amd64.deb"),
}


def verified(root, manifest, suffix, old):
    data = yaml.safe_load((root / manifest).read_bytes())
    version = data["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("not a stable release")
    item, = [f for f in data["files"] if f["url"].endswith(suffix)]
    name = item["url"]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.+-]+", name) or version not in name:
        raise ValueError("invalid filename")
    path = root / name
    stat = path.stat()
    if path.is_symlink() or not path.is_file() or not stat.st_size or stat.st_size != item["size"]:
        raise ValueError("incomplete file")
    meta = dict(version=version, filename=name, size=stat.st_size, sha512=item["sha512"],
                mtime=str(stat.st_mtime_ns), mirror=False)
    if all(old.get(k) == v for k, v in meta.items()) and re.fullmatch("[a-f0-9]{64}", old.get("sha256", "")):
        return old
    sha, integrity = hashlib.sha256(), hashlib.sha512()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1048576), b""):
            sha.update(chunk)
            integrity.update(chunk)
    if base64.b64encode(integrity.digest()).decode() != meta["sha512"] or path.stat() != stat:
        raise ValueError("checksum mismatch or file changed")
    return dict(meta, sha256=sha.hexdigest())


def sync(root, target):
    catalog = json.loads(target.read_bytes()) if target.exists() else {}
    changed, errors = [], []
    for key, (manifest, suffix) in TARGETS.items():
        try:
            new = verified(root, manifest, suffix, catalog.get(key, {}))
            if new != catalog.get(key):
                catalog[key] = new
                changed.append(new["filename"])
        except (OSError, ValueError, KeyError, TypeError, AttributeError, yaml.YAMLError) as exc:
            errors.append(f"{key}: {exc}")
    if changed:
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False, mode="w") as tmp:
            json.dump(catalog, tmp, indent=2)
            tmp.write("\n")
            os.fchmod(tmp.fileno(), 0o644)
        os.replace(tmp.name, target)
        print("Published", *changed)
    if errors:
        raise SystemExit("\n".join(errors))


if __name__ == "__main__":
    sync(Path(sys.argv[1]), Path(sys.argv[2]).resolve())
