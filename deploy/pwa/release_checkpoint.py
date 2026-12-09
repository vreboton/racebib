#!/usr/bin/env python3
"""Package, verify, or (on explicit operator invocation) select checkpoint releases."""
import argparse
import base64
import io
import json
import os
import re
import sys
import tempfile
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from release import (REPO, SHA, SafetyError, canonical, read_asset, read_url, request,
                     require, sha256, verify_release, verify_run)
from operations import operation_lock

LIMIT = 32 * 1024 * 1024
HEX = re.compile(r"[a-f0-9]{64}")
TAG = re.compile(r"racebib-checkpoint-([a-f0-9]{40})-([a-f0-9]{64})")
STATIC = {"index.html", "service-worker.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"}
ASSET = re.compile(r"assets/(?!\.{1,2}$)[A-Za-z0-9_.-]+")


def identity(source, key):
    require(SHA.fullmatch(source) and HEX.fullmatch(key), "Invalid source SHA or public-key fingerprint")
    return f"racebib-checkpoint-{source}-{key}"


def archive_files(raw):
    require(0 < len(raw) <= LIMIT, "Invalid checkpoint archive size")
    with ZipFile(io.BytesIO(raw)) as archive:
        entries = archive.infolist()
        names = {entry.filename for entry in entries}
        require(len(names) == len(entries) <= 512 and STATIC <= names, "Invalid checkpoint file inventory")
        require(all(name in STATIC or ASSET.fullmatch(name) for name in names), "Unexpected checkpoint path")
        require(sum(entry.file_size for entry in entries) <= LIMIT, "Checkpoint archive expands past size limit")
        files = {entry.filename: archive.read(entry) for entry in entries}
    manifest = json.loads(files["manifest.webmanifest"])
    require(manifest.get("scope") == "./" and manifest.get("start_url") == "./", "Unexpected checkpoint scope")
    return files


def package(source, key, output, run_id, attempt, workflow_sha):
    tag = identity(source, key)
    require(SHA.fullmatch(workflow_sha) and run_id > 0 and attempt > 0, "Invalid build provenance")
    require((output / "key.sha256").read_text().strip() == key, "Build public-key fingerprint mismatch")
    bundle = io.BytesIO()
    dist = output / "dist"
    with ZipFile(bundle, "w", compression=ZIP_DEFLATED) as archive:
        for file in sorted(dist.rglob("*")):
            if file.is_file():
                info = ZipInfo(file.relative_to(dist).as_posix())
                archive.writestr(info, file.read_bytes(), compress_type=ZIP_DEFLATED)
    raw = bundle.getvalue()
    archive_files(raw)
    manifest = {
        "format": 1, "repository": REPO, "source_sha": source, "key_sha256": key,
        "archive_digest": sha256(raw), "archive_size": len(raw),
        "build_image": build_image(),
        "publication": {"run_id": run_id, "attempt": attempt, "workflow_sha": workflow_sha},
    }
    (output / "checkpoint.zip").write_bytes(raw)
    (output / "checkpoint.json").write_bytes(canonical(manifest))
    return tag


def build_image():
    return Path(__file__).with_name("build-image.txt").read_text().strip()


def validate_bundle(manifest, source, key, raw):
    require(manifest.get("format") == 1 and manifest.get("repository") == REPO and
            manifest.get("source_sha") == source and manifest.get("key_sha256") == key,
            "Checkpoint source or signer mismatch")
    require(manifest.get("archive_size") == len(raw) and manifest.get("archive_digest") == sha256(raw),
            "Checkpoint archive digest or size mismatch")
    return archive_files(raw)


def verify(tag, expected_key):
    match = TAG.fullmatch(tag)
    require(match and match[2] == expected_key, "Checkpoint release does not match approved signer")
    source = match[1]
    verify_release(source)
    release = request("/releases/tags/" + tag)
    require(release and release.get("tag_name") == tag and release.get("immutable") is True and
            release.get("draft") is False, "Checkpoint release is not published and immutable")
    ref = request("/git/ref/tags/" + tag)
    target = ref.get("object", {}) if ref else {}
    require(target.get("type") == "commit" and target.get("sha") == source, "Checkpoint source tag mismatch")
    manifest = json.loads(read_asset(release, "checkpoint.json"))
    publication = manifest["publication"]
    revision = publication["workflow_sha"]
    require(SHA.fullmatch(revision), "Invalid publisher revision")
    comparison = request(f"/compare/{revision}...main")
    require(comparison and comparison.get("status") in ("ahead", "identical"), "Untrusted publisher revision")
    build = request(f"/contents/deploy/pwa/build-image.txt?ref={revision}")
    require(build and build.get("encoding") == "base64", "Missing pinned build definition")
    require(base64.b64decode(build["content"]).decode().strip() == manifest.get("build_image"),
            "Build image mismatch")
    run_id, attempt = publication["run_id"], publication["attempt"]
    verify_run(run_id, attempt, "publish-checkpoint.yml", "workflow_dispatch", revision, {"publish"})
    run = request(f"/actions/runs/{run_id}/attempts/{attempt}")
    require(run and run.get("display_title") == f"publish checkpoint {source} {expected_key}",
            "Publisher inputs do not match release")
    assets = [asset for asset in release.get("assets", []) if asset.get("name") == "checkpoint.zip"]
    require(len(assets) == 1 and assets[0].get("state") == "uploaded", "Missing checkpoint archive")
    raw, _ = read_url(f"https://github.com/{REPO}/releases/download/{tag}/checkpoint.zip",
                      {"User-Agent": "racebib-checkpoint-verifier"}, limit=LIMIT)
    require(assets[0].get("digest") == sha256(raw) and assets[0].get("size") == len(raw),
            "GitHub checkpoint asset digest or size mismatch")
    return manifest, validate_bundle(manifest, source, expected_key, raw)


def select(root, tag, manifest, files):
    """Serialize switches externally with the host lock. The active symlink is authoritative."""
    require(TAG.fullmatch(tag) and root.is_absolute(), "Invalid checkpoint path or tag")
    versions = root / "releases"
    versions.mkdir(parents=True, exist_ok=True)
    target = versions / tag
    # Keep provenance in the version directory, outside the web root.
    expected = {"checkpoint.json": canonical(manifest)}
    expected.update({"site/" + path: content for path, content in files.items()})
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=versions) as work:
            staged = Path(work) / "release"
            for name, content in expected.items():
                path = staged / PurePosixPath(name)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
            staged.rename(target)
    require(not target.is_symlink(), "Unsafe checkpoint release directory")
    entries = list(target.rglob("*"))
    require(all(not path.is_symlink() for path in entries), "Unexpected checkpoint symlink")
    actual = {path.relative_to(target).as_posix(): path.read_bytes()
              for path in entries if path.is_file()}
    require(actual == expected, "Existing checkpoint version differs from verified release")
    current = root / "current"
    previous = os.readlink(current) if current.is_symlink() else None
    require(previous is not None or not current.exists(), "Checkpoint current must be a release symlink")
    if previous:
        prior = PurePosixPath(previous).parts
        require(len(prior) == 3 and prior[0] == "releases" and TAG.fullmatch(prior[1]) and
                prior[2] == "site", "Unexpected active checkpoint reference")
    with tempfile.TemporaryDirectory(dir=root) as work:
        pointer = Path(work) / "current"
        pointer.symlink_to(f"releases/{tag}/site", target_is_directory=True)
        os.replace(pointer, current)
    return {"current": tag, "previous": PurePosixPath(previous).parts[1] if previous else None}


def main():
    cli = argparse.ArgumentParser()
    commands = cli.add_subparsers(dest="command", required=True)
    source = commands.add_parser("source")
    source.add_argument("sha")
    pack = commands.add_parser("pack")
    pack.add_argument("sha")
    pack.add_argument("key_sha256")
    pack.add_argument("output", type=Path)
    pack.add_argument("run_id", type=int)
    pack.add_argument("attempt", type=int)
    pack.add_argument("workflow_sha")
    local = commands.add_parser("verify-local")
    local.add_argument("sha")
    local.add_argument("key_sha256")
    local.add_argument("output", type=Path)
    for command in ("verify", "select"):
        parser = commands.add_parser(command)
        parser.add_argument("tag")
        parser.add_argument("key_sha256")
    args = cli.parse_args()
    if args.command == "source":
        verify_release(args.sha)
    elif args.command == "pack":
        print(package(args.sha, args.key_sha256, args.output, args.run_id, args.attempt, args.workflow_sha))
    elif args.command == "verify-local":
        identity(args.sha, args.key_sha256)
        manifest = json.loads((args.output / "checkpoint.json").read_bytes())
        validate_bundle(manifest, args.sha, args.key_sha256, (args.output / "checkpoint.zip").read_bytes())
        print(json.dumps(manifest, sort_keys=True))
    else:
        manifest, files = verify(args.tag, args.key_sha256)
        if args.command == "select":
            root = Path("/opt/racebib")
            with operation_lock(root / ".deployment.lock"):
                state = json.loads((root / "state/release-state.json").read_bytes())
                require(state.get("current") and state.get("inflight") is None,
                        "Application release state is unavailable or under maintenance")
                result = select(root / "checkpoint", args.tag, manifest, files)
        else:
            result = manifest
        print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (SafetyError, OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"Checkpoint release operation failed: {error}")
