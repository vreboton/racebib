# Manually approved Sydney deployment over SSM

`deploy-production.yml` runs only when dispatched on `main` in the RaceBib repository. It uses the existing `production` environment. The default mode, `validate`, verifies the release and AWS prerequisites without submitting an SSM command. The `deploy` mode also requires the production environment variable `RACEBIB_SSM_DEPLOY_ENABLED=true`.

Milestone 2.4.3 intentionally disabled the earlier SSM job using an event condition that could never match `workflow_dispatch`. The trusted Windows controller became the local deployment path. Keep it available under its own authorization. SSM avoids opening SSH ingress to GitHub-hosted runners or sharing a persistent runner with a public repository. It can be used only after the owner verifies the prerequisites below.

## Owner setup

1. Keep the GitHub production environment limited to the exact `main` branch, require manual approval from `vreboton` as its sole reviewer, and disable administrator bypass. Leave **Prevent self-review** unchecked so the owner can review a run they requested. The owner has accepted the loss of independent oversight. Protect `main` and changes to workflows. The deployment workflow reads back these rules before requesting AWS credentials and stops if the reviewer, branch rule, bypass setting, or owner approval setting is missing or incorrect.

   Rehearse using only `test-production-approval.yml`. Dispatch it on a non-main ref and confirm its job is skipped without a pending deployment. As `vreboton`, dispatch it twice on `main`. Confirm each run waits for manual review and has no started steps. Reject the first in **Review deployments** and verify the rejection record and absence of executed steps. Approve the second explicitly and verify the approval record and successful harmless job. The rehearsal workflow has no OIDC permission or AWS steps.
2. With an authorized read-only AWS session, confirm the running Sydney instance and IMDSv2 using [Sydney recovery readiness](sydney-recovery-readiness.md). Confirm it is a Linux `EC2Instance` in SSM with `Online` status and agent **3.3.2746.0 or later**. If needed, obtain separate authorization to install or upgrade the agent, attach a dedicated SSM instance profile and provide outbound access to the regional SSM endpoints. The [instance trust and agent policy](../../deploy/aws/) are starting templates. Preserve the host firewall and security groups.
3. Under separate host-change approval, install the reviewed host bundle with `deploy/install-server.sh` from the reviewed checkout. Verify the entire installed root-owned entry and import path and the restrictive ownership of configuration and credentials. Confirm that the host independently verifies GitHub provenance and can pull both GHCR digests, that its existing HTTPS origin and internal probes work, and that its MySQL volume, engine baseline, backup storage and release state are identified. The new document calls `ssm_approved.py`, so an installation containing only the old SSM entry cannot execute the deployment.
4. Create the account-owned command document **RaceBib-DeployApprovedRelease**, version **1**, from [deploy-document.json](../../deploy/aws/deploy-document.json). Restrict administration of all versions, document deletion/recreation and role configuration. Keep the older document outside the new role. Independently inspect the content and record AWS's version-1 SHA-256, for example:

   ```sh
   aws ssm get-document --region ap-southeast-2 --name RaceBib-DeployApprovedRelease --document-version 1
   aws ssm describe-document --region ap-southeast-2 --name RaceBib-DeployApprovedRelease --document-version 1      --query 'Document.{Owner:Owner,Version:DocumentVersion,HashType:HashType,Hash:Hash,Status:Status}'
   ```

5. Reuse or create the GitHub OIDC provider with audience `sts.amazonaws.com`. Render [github-trust.json](../../deploy/aws/github-trust.json) and [github-permissions.json](../../deploy/aws/github-permissions.json) with the actual account, `ap-southeast-2`, and exact reviewed instance ID. Use a dedicated role with maximum session duration 7200 seconds. Begin with only the read statements. The trust must match `repo:vreboton/racebib:environment:production` exactly. An environment subject does not encode a branch, so the GitHub branch restrictions are mandatory. Use short-lived OIDC credentials and keep long-lived AWS and database credentials off the runner.
6. Set the following variables on the **production environment**. Leave the deployment switch unset for the validation-only phase.

   | Variable | Value |
   | --- | --- |
   | `AWS_ACCOUNT_ID` | Verified 12-digit AWS account ID |
   | `AWS_DEPLOY_ROLE_ARN` | Dedicated OIDC role ARN in that account |
   | `AWS_INSTANCE_ID` | Exact existing Sydney instance ID |
   | `AWS_SSM_DOCUMENT_SHA256` | Reviewed lowercase SHA-256 for document version 1 |
   | `RACEBIB_SSM_DEPLOY_ENABLED` | Set to `true` only after completing validation and separately authorizing the deployment path |

7. Dispatch `validate` on `main` with a known immutable release. The owner must explicitly approve before the runner requests AWS credentials. Verify the account, exact document owner/version/hash, and the single online managed EC2 agent. Confirm CloudTrail shows no `SendCommand`. Validate deny cases against a disposable fixture or IAM simulator using an authorized administrator. Include wrong instance, legacy document, AWS-managed shell document, arbitrary SSM parameters, and missing permissions. If validation passes, separately approve the narrowly scoped `SendCommand` policy and enabling the deployment switch. IAM scopes document name and instance; the client pins the hash and version for every submission. Keep the job disabled if any prerequisite fails.

[AWS Systems Manager instance permissions](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-instance-permissions.html) Â· [GitHub OIDC in AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws) Â· [SSM agent parameter requirements](https://docs.aws.amazon.com/systems-manager/latest/userguide/parameter-troubleshooting.html)

## Review each deployment

- Select a full source SHA and, only when needed, the exact immutable recovery tag for that SHA. The runner verifies CI/publication provenance and both live OCI digests before obtaining AWS credentials. The host repeats release verification and pulls by digest.
- Before approval, record the target, current and previous verified release, live schema and ordered migration IDs, and expected compatible schema for the candidate. Check disk capacity, a verifiable recent backup and the rehearsed recovery procedure. Confirm the target has no maintenance marker or orphaned maintenance container. If schema compatibility or recovery evidence is unknown, withhold approval. Schema-changing releases use the separately approved database maintenance path in the [EC2 runbook](aws-ec2.md).
- The workflow submits the fixed ordinary deploy command only. The engine owns the host lock, checks database/runtime state, pulls before stopping writers, creates the required backup before starting the candidate, verifies exact schema, checks API readiness and web/HTTPS routing, and commits release state only after success. The SSM receipt must match the verified selector, manifest and both images, with a successful schema receipt. Probe public HTTPS from an authorized network. The optional runner probe is appropriate only when already permitted by ingress.
- On any uncertain submission, lost connection, timeout, mismatched receipt or failed health check, inspect the recorded command and host state before retrying. Keep root-only logs and the maintenance marker. External probe failure is reported separately from a verified host deployment. No workflow step clears state, reruns a command automatically, migrates, restores, or rolls back. The operator uses the existing recovery procedure, with image rollback restricted to compatible schema and database recovery separately approved.
