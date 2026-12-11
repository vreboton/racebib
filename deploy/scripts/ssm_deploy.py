"""Approved production SSM client. Submission is single-attempt and receipt-verified."""
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

from release import request
from transport_common import parameters

DOCUMENT = "RaceBib-DeployApprovedRelease"
REGION = "ap-southeast-2"
MIN_AGENT = (3, 3, 2746, 0)


def aws(*args):
    environment = os.environ.copy()
    # SendCommand has no client idempotency token. A lost response must never
    # trigger SDK/CLI retries that could execute the deployment twice.
    environment["AWS_MAX_ATTEMPTS"] = "1"
    result = subprocess.run(["aws", "ssm", *args, "--region", REGION, "--output", "json", "--no-cli-pager"],
                            capture_output=True, text=True, timeout=45, env=environment)
    if result.returncode:
        if "InvocationDoesNotExist" in result.stderr and args[0] == "get-command-invocation":
            return None
        raise RuntimeError("SSM API failed; inspect AWS audit records and host state before retrying")
    return json.loads(result.stdout)


def wait(command_id, instance, *, client=aws, sleep=time.sleep, clock=time.monotonic):
    deadline = clock() + 3900
    while clock() < deadline:
        value = client("get-command-invocation", "--command-id", command_id, "--instance-id", instance)
        if value is not None:
            status = value["Status"]
            if status == "Success":
                if value.get("ResponseCode") != 0:
                    raise RuntimeError("SSM success had a nonzero response code")
                return value
            if status not in {"Pending", "InProgress", "Delayed", "Cancelling"}:
                raise RuntimeError("SSM deployment ended: " + status + "; inspect host maintenance state")
        sleep(10)
    raise RuntimeError("SSM observation timed out; remote outcome unknown. Inspect command and host before retrying")


def configuration():
    account = os.environ.get("AWS_ACCOUNT_ID", "")
    role = os.environ.get("AWS_DEPLOY_ROLE_ARN", "")
    instance = os.environ.get("INSTANCE_ID", "")
    document_hash = os.environ.get("DOCUMENT_SHA256", "")
    mode = os.environ.get("DEPLOY_MODE", "")
    if not re.fullmatch(r"[0-9]{12}", account) or not re.fullmatch(
            rf"arn:aws:iam::{account}:role/[a-zA-Z0-9+=,.@_/-]+", role):
        raise ValueError("A valid AWS account and matching deployment role ARN are required")
    if not re.fullmatch(r"i-[0-9a-f]{17}", instance):
        raise ValueError("A single EC2 instance ID is required")
    if not re.fullmatch(r"[0-9a-f]{64}", document_hash):
        raise ValueError("An independently approved SSM document SHA256 is required")
    if mode not in {"validate", "deploy"}:
        raise ValueError("Choose validate or deploy")
    if mode == "deploy" and os.environ.get("DEPLOY_ENABLED") != "true":
        raise ValueError("Production SSM deployment is disabled; complete the owner checklist")
    return account, instance, document_hash, mode


def verify_protection():
    configuration()
    environment = request("/environments/production")
    if not environment or environment.get("can_admins_bypass") is not False:
        raise RuntimeError("Production must disallow administrator bypass")
    reviewers = [rule for rule in environment["protection_rules"] if rule["type"] == "required_reviewers"]
    if len(reviewers) != 1 or [
            (reviewer.get("type"), reviewer.get("reviewer", {}).get("login"))
            for reviewer in reviewers[0].get("reviewers", [])] != [("User", "vreboton")]:
        raise RuntimeError("Production must require explicit approval from vreboton as the sole reviewer")
    if reviewers[0].get("prevent_self_review") is not False:
        raise RuntimeError("Production must allow vreboton to approve an owner-requested run")
    if environment.get("deployment_branch_policy") != {"protected_branches": False, "custom_branch_policies": True}:
        raise RuntimeError("Production must use a custom main-only branch policy")
    policies = request("/environments/production/deployment-branch-policies")
    if not policies or policies.get("total_count") != 1 or [
            (rule.get("name"), rule.get("type")) for rule in policies["branch_policies"]] != [("main", "branch")]:
        raise RuntimeError("Production must allow exactly the main branch")


def preflight():
    account, instance, document_hash, _ = configuration()
    document = aws("describe-document", "--name", DOCUMENT, "--document-version", "1")["Document"]
    if (document["Owner"], document["DocumentVersion"], document["HashType"], document["Hash"],
            document["Status"], document["DocumentType"]) != (account, "1", "Sha256", document_hash, "Active", "Command"):
        raise RuntimeError("The approved SSM document metadata did not match")
    nodes = aws("describe-instance-information", "--filters", f"Key=InstanceIds,Values={instance}")["InstanceInformationList"]
    if len(nodes) != 1:
        raise RuntimeError("Target is not registered as a single SSM managed node")
    node = nodes[0]
    version = node.get("AgentVersion", "")
    if (node.get("InstanceId") != instance or node.get("PingStatus") != "Online"
            or node.get("PlatformType") != "Linux" or node.get("ResourceType") != "EC2Instance"
            or not re.fullmatch(r"[0-9]+(?:\.[0-9]+){3}", version)
            or tuple(map(int, version.split("."))) < MIN_AGENT):
        raise RuntimeError("Target must be online in SSM with a supported Linux EC2 agent")
    print("Verified pinned SSM document and online Sydney managed node")


def main():
    _, instance, document_hash, mode = configuration()
    if mode != "deploy":
        raise ValueError("Command submission requires deploy mode")
    source, tag = os.environ["SOURCE"], os.environ.get("RELEASE_TAG", "")
    values = parameters(source, tag)
    expected = json.loads((Path(os.environ["RUNNER_TEMP"]) / "racebib-release.json").read_text())
    if set(expected) != {"source_sha", "release_tag", "manifest_digest", "api", "web"} or (
            expected["source_sha"], expected["release_tag"]) != (source, tag or "racebib-" + source):
        raise ValueError("Verified release evidence does not match the dispatch selector")
    result = aws("send-command", "--instance-ids", instance,
                 "--document-name", DOCUMENT, "--document-version", "1",
                 "--document-hash", document_hash, "--document-hash-type", "Sha256",
                 "--timeout-seconds", "120", "--parameters", json.dumps(values),
                 "--comment", "RaceBib approved immutable release deployment")
    command_id = result["Command"]["CommandId"]
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", command_id):
        raise RuntimeError("SSM submission returned an invalid command ID; inspect before retrying")
    print("SSM command ID:", command_id, flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
            stream.write("SSM command ID: `" + command_id + "`\n")
    # Raw remote stdout/stderr may contain operational secrets; never print it.
    result = wait(command_id, instance)
    output("remote_command", "succeeded")
    verify_receipt(result.get("StandardOutputContent", ""), expected)
    output("host_state", "verified")
    print("Remote deployment succeeded; host release state verified. External HTTPS availability is a separate check.")


def output(key, value):
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
            stream.write(key + "=" + value + "\n")


def verify_receipt(stdout, expected):
    receipts = [line[len("RACEBIB_RESULT "):] for line in stdout.splitlines() if line.startswith("RACEBIB_RESULT ")]
    if len(receipts) != 1:
        raise RuntimeError("Remote command completed but host release-state receipt is missing or ambiguous")
    value = json.loads(receipts[0])
    if not isinstance(value, dict):
        raise RuntimeError("Remote deployment receipt is invalid")
    schema_hash = value.pop("schema_hash", None)
    if (not isinstance(schema_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", schema_hash)
            or value != dict(expected, deployment="succeeded", host_state="verified")):
        raise RuntimeError("Remote command completed but target host release state was not verified")


if __name__ == "__main__":
    actions = {"config": verify_protection, "preflight": preflight, "submit": main}
    try:
        actions[sys.argv[1]]()
    except (ValueError, RuntimeError) as error:
        # JSON parse exceptions may contain raw AWS-provided content.
        if type(error) in {ValueError, RuntimeError}:
            print(str(error), file=sys.stderr)
        else:
            print("Invalid deployment response; inspect state before retrying.", file=sys.stderr)
        sys.exit(1)
    except (KeyError, IndexError, TypeError, OSError, subprocess.TimeoutExpired):
        print("Deployment step failed; inspect AWS audit and host state before retrying.", file=sys.stderr)
        sys.exit(1)
