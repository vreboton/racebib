import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import subprocess
import textwrap
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import ssm_deploy
import ssm_approved
import ssm_entry

ROOT = Path(__file__).resolve().parents[2]
SHA = "a" * 40
INSTANCE = "i-" + "a" * 17
ACCOUNT = "123456789012"
HASH = "b" * 64
EVIDENCE = {"source_sha": SHA, "release_tag": "racebib-" + SHA,
            "manifest_digest": "sha256:" + "c" * 64, "api": "api@sha256:" + "d" * 64,
            "web": "web@sha256:" + "e" * 64}
RECEIPT = dict(EVIDENCE, deployment="succeeded", host_state="verified", schema_hash="f" * 64)
CONFIG = {"SOURCE": SHA, "INSTANCE_ID": INSTANCE, "DOCUMENT_SHA256": HASH,
          "AWS_ACCOUNT_ID": ACCOUNT, "AWS_DEPLOY_ROLE_ARN": f"arn:aws:iam::{ACCOUNT}:role/RaceBibTest",
          "DEPLOY_MODE": "deploy", "DEPLOY_ENABLED": "true"}


class SsmTests(unittest.TestCase):
    def test_cli_disables_implicit_send_retries_and_never_prints_raw_errors(self):
        with patch("ssm_deploy.subprocess.run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = '{"Command": {"CommandId": "id"}}'
            ssm_deploy.aws("send-command", "--parameters", "{}")
            self.assertEqual(run.call_args.kwargs["env"]["AWS_MAX_ATTEMPTS"], "1")
            run.return_value.returncode = 1
            run.return_value.stderr = "sensitive error details"
            with self.assertRaises(RuntimeError) as error:
                ssm_deploy.aws("send-command")
            self.assertNotIn("sensitive", str(error.exception))

    def test_rejects_shell_options_short_sha_and_mismatched_recovery(self):
        for source, tag in [("main", ""), (SHA + ";id", ""), (SHA, "--migrate"),
                            (SHA, "racebib-" + "b" * 40 + "-recovery-1-1")]:
            with self.subTest(source=source, tag=tag), self.assertRaises(ValueError):
                ssm_deploy.parameters(source, tag)
        tag = "racebib-" + SHA + "-recovery-123-1"
        self.assertEqual(ssm_deploy.parameters(SHA, tag)["ReleaseTag"], [tag])

    def test_poll_handles_eventual_consistency_and_requires_success(self):
        replies = iter([None, {"Status": "InProgress"}, {"Status": "Success", "ResponseCode": 0}])
        ssm_deploy.wait("id", "instance", client=lambda *a: next(replies), sleep=lambda n: None)
        for status in ["Failed", "TimedOut", "Cancelled", "DeliveryTimedOut", "Undeliverable"]:
            with self.subTest(status=status), self.assertRaises(RuntimeError):
                ssm_deploy.wait("id", "instance", client=lambda *a: {"Status": status})
        with self.assertRaises(RuntimeError):
            ssm_deploy.wait("id", "instance", client=lambda *a: {"Status": "Success", "ResponseCode": 1})

    def test_timeout_does_not_resubmit_or_cancel(self):
        ticks = iter([0, 4000])
        calls = []
        with self.assertRaisesRegex(RuntimeError, "outcome unknown"):
            ssm_deploy.wait("id", "instance", clock=lambda: next(ticks), client=lambda *a: calls.append(a))
        self.assertEqual(calls, [])

    def test_state_projection_rejects_wrong_target_and_barrier_without_leaking(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "state").mkdir()
            state = {"current": {"manifest": {"source_sha": SHA}}, "inflight": None, "secret": "sensitive"}
            for inflight, target, succeeds in [(None, SHA, True), (None, "b" * 40, False),
                                                ({"stage": "backed-up"}, SHA, False)]:
                state["inflight"] = inflight
                (root / "state/release-state.json").write_text(json.dumps(state))
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    if succeeds:
                        ssm_entry.inspect_state(target, root)
                    else:
                        with self.assertRaises(RuntimeError):
                            ssm_entry.inspect_state(target, root)
                self.assertNotIn("sensitive", output.getvalue())

    def test_host_entry_uses_existing_deploy_without_migrations_and_checks_failure_state(self):
        tag = "racebib-" + SHA + "-recovery-12-1"
        env = {"SSM_SourceSha": SHA, "SSM_ReleaseTag": tag, "GH_TOKEN": "never-forward"}
        with patch.dict(os.environ, env, clear=True), patch.object(os, "geteuid", return_value=0, create=True), \
             patch("ssm_approved.os.umask"), patch("ssm_approved.tempfile.mkstemp", return_value=(42, "/tmp/test")), \
             patch("ssm_approved.os.fdopen", unittest.mock.mock_open()), patch("ssm_approved.subprocess.run") as run, \
             patch("ssm_approved.inspect_state", return_value=dict(RECEIPT, release_tag=tag)) as inspect, \
             contextlib.redirect_stdout(io.StringIO()) as stdout:
            run.return_value.returncode = 0
            ssm_approved.main()
            self.assertEqual(run.call_args.args[0],
                             ["/bin/bash", "/opt/racebib/scripts/deploy.sh", SHA, "--release-tag", tag])
            self.assertNotIn("GH_TOKEN", run.call_args.kwargs["env"])
            inspect.assert_called_once_with(SHA)
            self.assertIn("RACEBIB_RESULT ", stdout.getvalue())
            inspect.reset_mock()
            run.return_value.returncode = 1
            with self.assertRaises(RuntimeError):
                ssm_approved.main()
            inspect.assert_not_called()
            run.return_value.returncode = 0
            inspect.return_value = RECEIPT
            with self.assertRaisesRegex(RuntimeError, "selector differs"):
                ssm_approved.main()

    def test_document_has_only_fixed_command_and_validated_environment_parameters(self):
        doc = json.loads((ROOT / "deploy/aws/deploy-document.json").read_text())
        self.assertEqual(set(doc["parameters"]), {"SourceSha", "ReleaseTag"})
        for param in doc["parameters"].values():
            self.assertEqual(param["interpolationType"], "ENV_VAR")
            self.assertIn("allowedPattern", param)
        self.assertEqual(doc["mainSteps"][0]["inputs"]["runCommand"],
                         ["exec /usr/bin/python3 -I -B /opt/racebib/scripts/ssm_approved.py"])

    def test_workflow_dispatch_gate_permissions_and_transport(self):
        workflow = (ROOT / ".github/workflows/deploy-production.yml").read_text()
        self.assertIn("workflow_dispatch:", workflow)
        self.assertNotIn("  push:", workflow)
        self.assertNotIn("  workflow_run:", workflow)
        self.assertIn("environment: production", workflow)
        self.assertIn("github.ref == 'refs/heads/main'", workflow)
        self.assertIn("id-token: write", workflow)
        self.assertIn("cancel-in-progress: false", workflow)
        for forbidden in ["--migrate", "DEPLOY_SSH_KEY", "StrictHostKeyChecking=no", "curl -k"]:
            self.assertNotIn(forbidden, workflow)
        self.assertLess(workflow.index("local_verify.py"), workflow.index("configure-aws-credentials@"))
        self.assertIn("--proto '=https'", workflow)
        self.assertIn("if: inputs.mode == 'deploy' && inputs.verify_external_https", workflow)
        self.assertIn("default: validate", workflow)
        self.assertLess(workflow.index("ssm_deploy.py config"), workflow.index("configure-aws-credentials@"))
        self.assertLess(workflow.index("ssm_deploy.py preflight"), workflow.index("ssm_deploy.py submit"))
        self.assertIn("verify_external_https:", workflow)
        self.assertIn("default: false", workflow.split("verify_external_https:")[1].split("permissions:")[0])
        self.assertIn("steps.remote.outputs.remote_command", workflow)
        self.assertIn("steps.remote.outputs.host_state", workflow)
        self.assertIn("steps.external.outcome", workflow)
        self.assertNotIn("continue-on-error", workflow)
        for forbidden in ["authorize-security-group", "revoke-security-group", "recover.sh", "rollback.sh"]:
            self.assertNotIn(forbidden, workflow)

    def test_receipt_requires_exact_target_and_single_verified_result(self):
        prefix = "RACEBIB_RESULT "
        line = prefix + json.dumps(RECEIPT)
        ssm_deploy.verify_receipt("non-secret projection\n" + line, EVIDENCE)
        for key in EVIDENCE.keys() | {"schema_hash", "host_state"}:
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                ssm_deploy.verify_receipt(prefix + json.dumps(dict(RECEIPT, **{key: "other"})), EVIDENCE)
        for stdout in ["", line + "\n" + line, prefix + "invalid"]:
            with self.subTest(stdout=stdout), self.assertRaises((RuntimeError, ValueError)):
                ssm_deploy.verify_receipt(stdout, EVIDENCE)

    def test_submission_pins_version_hash_and_emits_independent_results(self):
        with tempfile.TemporaryDirectory() as temp:
            evidence_path = Path(temp) / "racebib-release.json"
            evidence_path.write_text(json.dumps(EVIDENCE))
            env = dict(CONFIG, RUNNER_TEMP=temp)
            receipt = "RACEBIB_RESULT " + json.dumps(RECEIPT)
            with patch.dict(os.environ, env, clear=True), patch("ssm_deploy.aws") as aws, \
                 patch("ssm_deploy.wait", return_value={"StandardOutputContent": receipt}) as wait, \
                 patch("ssm_deploy.output") as output:
                aws.return_value = {"Command": {"CommandId": "11111111-2222-3333-4444-555555555555"}}
                ssm_deploy.main()
                args = aws.call_args.args
                self.assertEqual(args[args.index("--document-name") + 1], ssm_deploy.DOCUMENT)
                self.assertEqual(args[args.index("--document-version") + 1], "1")
                self.assertEqual(args[args.index("--document-hash") + 1], HASH)
                self.assertEqual(args[args.index("--document-hash-type") + 1], "Sha256")
                aws.assert_called_once()
                output.assert_any_call("remote_command", "succeeded")
                output.assert_any_call("host_state", "verified")
                output.reset_mock()
                wait.return_value = {"StandardOutputContent": "missing receipt"}
                with self.assertRaises(RuntimeError):
                    ssm_deploy.main()
                output.assert_called_once_with("remote_command", "succeeded")

    def test_invalid_configuration_or_validate_mode_prevents_submission(self):
        for override in [{"DOCUMENT_SHA256": value} for value in ["", "$LATEST", "c" * 63, "A" * 64]] + [
                {"DEPLOY_ENABLED": ""}, {"DEPLOY_MODE": "validate"}, {"AWS_ACCOUNT_ID": "234567890123"},
                {"INSTANCE_ID": "i-*"}]:
            with self.subTest(override=override), patch.dict(os.environ, dict(CONFIG, **override), clear=True), \
                 patch("ssm_deploy.aws") as aws, self.assertRaises(ValueError):
                ssm_deploy.main()
            aws.assert_not_called()

    def test_protection_requires_reviewers_no_bypass_and_main_only(self):
        policy = {"protected_branches": False, "custom_branch_policies": True}
        owner = {"type": "User", "reviewer": {"id": 1, "login": "vreboton"}}
        review = {"type": "required_reviewers", "reviewers": [owner], "prevent_self_review": False}
        environment = {"can_admins_bypass": False, "protection_rules": [review], "deployment_branch_policy": policy}
        branches = {"total_count": 1, "branch_policies": [{"name": "main", "type": "branch"}]}
        cases = [(environment, branches, True), (None, branches, False),
                 (dict(environment, can_admins_bypass=True), branches, False),
                 (dict(environment, protection_rules=[]), branches, False),
                 (dict(environment, protection_rules=[dict(review, prevent_self_review=True)]), branches, False),
                 (dict(environment, protection_rules=[dict(review, reviewers=[])]), branches, False),
                 (dict(environment, protection_rules=[dict(review, reviewers=[{"type": "Team", "reviewer": {"login": "vreboton"}}])]), branches, False),
                 (dict(environment, protection_rules=[dict(review, reviewers=[{"type": "User", "reviewer": {"login": "other"}}])]), branches, False),
                 (dict(environment, protection_rules=[dict(review, reviewers=[owner, owner])]), branches, False),
                 (environment, dict(branches, total_count=2), False),
                 (environment, dict(branches, branch_policies=[{"name": "main", "type": "tag"}]), False),
                 (environment, None, False)]
        for rules, refs, succeeds in cases:
            with self.subTest(rules=rules, refs=refs), patch.dict(os.environ, CONFIG, clear=True), \
                 patch("ssm_deploy.request", side_effect=[rules, refs]), patch("ssm_deploy.aws") as aws:
                if succeeds:
                    ssm_deploy.verify_protection()
                else:
                    with self.assertRaises(RuntimeError):
                        ssm_deploy.verify_protection()
                aws.assert_not_called()

    def test_preflight_is_read_only_and_requires_exact_online_node_and_document(self):
        document = {"Owner": ACCOUNT, "DocumentVersion": "1", "HashType": "Sha256", "Hash": HASH,
                    "Status": "Active", "DocumentType": "Command"}
        node = {"InstanceId": INSTANCE, "PingStatus": "Online", "PlatformType": "Linux",
                "ResourceType": "EC2Instance", "AgentVersion": "3.3.2746.0"}
        cases = [(document, [node], True), (dict(document, Hash="c" * 64), [node], False),
                 (dict(document, Owner="987654321098"), [node], False), (document, [], False),
                 (document, [dict(node, PingStatus="ConnectionLost")], False),
                 (document, [dict(node, AgentVersion="3.3.2745.0")], False)]
        for doc, nodes, succeeds in cases:
            with self.subTest(doc=doc, nodes=nodes), patch.dict(os.environ, dict(CONFIG, DEPLOY_MODE="validate"), clear=True), \
                 patch("ssm_deploy.aws", side_effect=[{"Document": doc}, {"InstanceInformationList": nodes}]) as aws:
                if succeeds:
                    ssm_deploy.preflight()
                else:
                    with self.assertRaises(RuntimeError):
                        ssm_deploy.preflight()
                self.assertTrue(all(call.args[0] in {"describe-document", "describe-instance-information"}
                                    for call in aws.call_args_list))

    @unittest.skipUnless(os.name == "posix", "Health shell runs on the Linux runner")
    def test_external_probe_checks_tls_http_and_exit_status_once(self):
        workflow = (ROOT / ".github/workflows/deploy-production.yml").read_text()
        step = workflow.split("      - name: Verify external HTTPS", 1)[1].split("      - name: Report outcome", 1)[0]
        script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            curl = root / "curl"
            curl.write_text('#!/bin/bash\necho call >> "$CALLS"\nprintf "%s" "$HTTP_CODE"\nexit "$CURL_EXIT"\n')
            curl.chmod(0o755)
            for code, exit_code, succeeds in [("200", "0", True), ("301", "0", False),
                                               ("000", "60", False), ("200", "18", False)]:
                calls = root / "calls"
                calls.write_text("")
                env = dict(os.environ, PATH=temp + os.pathsep + os.environ["PATH"],
                           CALLS=str(calls), HTTP_CODE=code, CURL_EXIT=exit_code)
                result = subprocess.run(["bash", "-c", script], env=env, capture_output=True)
                self.assertEqual(result.returncode == 0, succeeds)
                self.assertEqual(calls.read_text().splitlines(), ["call"])

    def test_iam_only_allows_fixed_document_and_instance(self):
        policy = json.loads((ROOT / "deploy/aws/github-permissions.json").read_text())
        send, describe, read = policy["Statement"]
        self.assertEqual(send["Action"], "ssm:SendCommand")
        self.assertEqual(len(send["Resource"]), 2)
        self.assertTrue(all("*" not in resource for resource in send["Resource"]))
        self.assertEqual(describe["Action"], "ssm:DescribeDocument")
        self.assertEqual(describe["Resource"], send["Resource"][0])
        self.assertEqual(set(read["Action"]), {"ssm:GetCommandInvocation", "ssm:DescribeInstanceInformation"})
        self.assertEqual(read["Condition"], {"StringEquals": {"aws:RequestedRegion": "REGION"}})
        trust = json.loads((ROOT / "deploy/aws/github-trust.json").read_text())
        statement, = trust["Statement"]
        self.assertEqual(statement["Action"], "sts:AssumeRoleWithWebIdentity")
        self.assertEqual(statement["Principal"], {
            "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"})
        self.assertEqual(set(statement["Condition"]), {"StringEquals"})
        condition = statement["Condition"]["StringEquals"]
        self.assertEqual(set(condition), {"token.actions.githubusercontent.com:aud",
                                          "token.actions.githubusercontent.com:sub"})
        self.assertEqual(condition["token.actions.githubusercontent.com:aud"], "sts.amazonaws.com")
        self.assertEqual(condition["token.actions.githubusercontent.com:sub"],
                         "repo:vreboton@3586646/racebib@1439519085:environment:production")


if __name__ == "__main__":
    unittest.main()
