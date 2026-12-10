import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import release


class ReleaseAncestryTests(unittest.TestCase):
    source = "a" * 40

    def verify_response(self, body=None, status=None):
        with patch.object(release, "auth", return_value={"github_token": None}), patch.object(
            release.urllib.request, "build_opener"
        ) as opener:
            request = opener.return_value.open
            if status:
                error = HTTPError("https://api.github.com", status, "error", {}, io.BytesIO())
                self.addCleanup(error.close)
                request.side_effect = error
            else:
                response = MagicMock()
                response.read.side_effect = io.BytesIO(body).read
                request.return_value.__enter__.return_value = response
            try:
                release.verify_main_ancestor(self.source)
            finally:
                if request.called:
                    self.assertTrue(request.call_args.args[0].full_url.endswith(
                        f"/compare/{self.source}...main?per_page=1&page=2"
                    ))

    def test_long_and_identical_history_use_bounded_page(self):
        for status, commits in (("ahead", 800), ("identical", 0)):
            with self.subTest(status=status):
                self.verify_response(json.dumps({
                    "status": status, "total_commits": commits,
                    "merge_base_commit": {"sha": self.source},
                }).encode())

    def test_invalid_or_truncated_response_fails_closed(self):
        for reply in (
            b'{"status":"ahead"',
            b" " * (1024 * 1024 + 1),
            b'{"status":"ahead"}',
            b'{"status":"ahead","merge_base_commit":{"sha":"other"}}',
            json.dumps({"status": "diverged", "merge_base_commit": {"sha": self.source}}).encode(),
        ):
            with self.subTest(reply=reply[:80]), self.assertRaises(release.SafetyError):
                self.verify_response(reply)

    def test_api_errors_and_rate_limits_fail_closed(self):
        for status in (403, 404, 429, 500):
            with self.subTest(status=status), self.assertRaises(release.SafetyError):
                self.verify_response(status=status)
