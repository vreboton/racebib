import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pwa"))
import release_checkpoint as checkpoint

SOURCE = "1" * 40
PREVIOUS = "2" * 40
KEY = "a" * 64


class CheckpointReleaseTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.output = Path(directory.name)
        dist = self.output / "dist"
        dist.mkdir()
        for name in checkpoint.STATIC:
            (dist / name).write_text("synthetic")
        (dist / "manifest.webmanifest").write_text('{"scope":"./","start_url":"./"}')
        (self.output / "key.sha256").write_text(KEY)

    def pack(self, source=SOURCE):
        tag = checkpoint.package(source, KEY, self.output, 123, 1, PREVIOUS)
        manifest = json.loads((self.output / "checkpoint.json").read_bytes())
        return tag, manifest, (self.output / "checkpoint.zip").read_bytes()

    def test_reproducible_archive_checksum_source_and_signer(self):
        tag, manifest, raw = self.pack()
        self.assertEqual((tag, manifest, raw), self.pack())
        self.assertEqual(checkpoint.STATIC, set(checkpoint.validate_bundle(manifest, SOURCE, KEY, raw)))
        for source, key, contents in ((PREVIOUS, KEY, raw), (SOURCE, "b" * 64, raw), (SOURCE, KEY, raw + b"x")):
            with self.subTest(source=source, key=key, size=len(contents)):
                with self.assertRaises(checkpoint.SafetyError):
                    checkpoint.validate_bundle(manifest, source, key, contents)
        with self.assertRaises(checkpoint.SafetyError):
            checkpoint.package(SOURCE, "b" * 64, self.output, 123, 1, PREVIOUS)

    def test_rejects_unexpected_archive_path(self):
        archive = io.BytesIO()
        with ZipFile(archive, "w") as output:
            for name in checkpoint.STATIC | {"../unexpected"}:
                output.writestr(name, "synthetic")
        with self.assertRaisesRegex(checkpoint.SafetyError, "Unexpected checkpoint path"):
            checkpoint.archive_files(archive.getvalue())

    def test_remote_verifier_rejects_mutability_and_wrong_publish_inputs(self):
        tag, manifest, raw = self.pack()
        remote = {"tag_name": tag, "immutable": False, "draft": False, "assets": [
            {"name": "checkpoint.zip", "state": "uploaded", "digest": checkpoint.sha256(raw), "size": len(raw)}]}
        from base64 import b64encode

        def get(path):
            if path.startswith("/releases/"):
                return remote
            if path.startswith("/git/ref/"):
                return {"object": {"type": "commit", "sha": SOURCE}}
            if path.startswith("/contents/"):
                return {"encoding": "base64", "content": b64encode(checkpoint.build_image().encode()).decode()}
            return run

        run = {"display_title": "wrong source"}
        with (patch.object(checkpoint, "request", side_effect=get),
              patch.object(checkpoint, "verify_release"),
              patch.object(checkpoint, "verify_main_ancestor") as ancestry,
              patch.object(checkpoint, "verify_run") as verify_run,
              patch.object(checkpoint, "read_asset", return_value=json.dumps(manifest).encode()),
              patch.object(checkpoint, "read_url", return_value=(raw, {}))):
            with self.assertRaisesRegex(checkpoint.SafetyError, "immutable"):
                checkpoint.verify(tag, KEY)
            remote["immutable"] = True
            with self.assertRaisesRegex(checkpoint.SafetyError, "Publisher inputs"):
                checkpoint.verify(tag, KEY)
            run["display_title"] = f"publish checkpoint {SOURCE} {KEY}"
            self.assertEqual(checkpoint.verify(tag, KEY)[0], manifest)
            ancestry.assert_called_with(manifest["publication"]["workflow_sha"])
            verify_run.assert_called_with(123, 1, "publish-checkpoint.yml", "workflow_dispatch",
                                          PREVIOUS, {"publish"})

    @unittest.skipIf(os.name == "nt", "Host pointer selection runs on Linux")
    def test_atomic_selection_and_rollback_reject_modified_version(self):
        root = self.output / "served"
        versions = [self.pack(source) for source in (SOURCE, PREVIOUS)]
        for index in (0, 1, 0):
            tag, manifest, raw = versions[index]
            files = checkpoint.validate_bundle(manifest, manifest["source_sha"], KEY, raw)
            result = checkpoint.select(root, tag, manifest, files)
            self.assertEqual(result["current"], tag)
            self.assertEqual((root / "current").resolve(), root / "releases" / tag / "site")
            self.assertFalse((root / "current/checkpoint.json").exists())
        tag, manifest, raw = versions[1]
        (root / "releases" / tag / "site/index.html").write_text("changed")
        with self.assertRaisesRegex(checkpoint.SafetyError, "differs"):
            checkpoint.select(root, tag, manifest, checkpoint.archive_files(raw))
        self.assertIn(versions[0][0], os.readlink(root / "current"))
