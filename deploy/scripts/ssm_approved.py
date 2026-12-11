"""SSM entry point for an ordinary, schema-preserving application deployment."""
import json
from pathlib import Path
import os
import subprocess
import tempfile
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from ssh_entry import inspect_state
from transport_common import parameters


def main():
    source = os.environ["SSM_SourceSha"]
    tag = os.environ.get("SSM_ReleaseTag", "")
    parameters(source, tag)
    if os.geteuid() != 0:
        raise RuntimeError("SSM operation requires root")
    args = ["/bin/bash", "/opt/racebib/scripts/deploy.sh", source]
    if tag:
        args += ["--release-tag", tag]
    os.umask(0o077)
    # Keep detailed output on the host. Never read or transmit .env here.
    descriptor, log_path = tempfile.mkstemp(prefix="ssm-deployment-", suffix=".log", dir="/opt/racebib/state")
    print("Root-only deployment log:", Path(log_path).name, flush=True)
    with os.fdopen(descriptor, "w", encoding="utf-8") as log:
        environment = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                       "HOME": "/root"}
        result = subprocess.run(args, stdout=log, stderr=subprocess.STDOUT, check=False, env=environment)
    if result.returncode:
        raise RuntimeError("Deployment failed; inspect root-only log and use existing recovery procedure")
    receipt = inspect_state(source)
    if receipt["release_tag"] != (tag or "racebib-" + source):
        raise RuntimeError("Recorded release selector differs from the requested selector")
    print("RACEBIB_RESULT " + json.dumps(receipt))

if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Deployment unconfirmed; inspect host state and root-only logs before retrying.", file=sys.stderr)
        sys.exit(1)
