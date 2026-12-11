---
title: Validate production approval and managed node before enabling Sydney CD
author: Vreboton
date: 2026-12-11
branch: chore/sydney-production-cd
id: l-d7610849
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/deploy-production.yml"
  - deploy/aws/README.md
  - deploy/aws/deploy-document.json
  - deploy/aws/github-permissions.json
  - deploy/scripts/ssm_deploy.py
  - deploy/tests/test_local_controller.py
  - deploy/tests/test_ssm.py
  - docs/deployment/aws-ec2.md
  - docs/deployment/github-actions-ssh.md
  - docs/deployment/github-actions-ssm.md
---

## Decided
In deploy/scripts/ssm_deploy.py use a separate version-1 SSM document and fixed host entry because the earlier entry could execute before the client discovered that its SHA-only receipt lacked exact artifact identity. Start with metadata-only validation and keep the Windows controller under local authorization.

## Tried and ruled out
Changing deploy-production.yml's old trigger alone leaves approval configuration, managed-node enrollment and host installation unchecked. EC2 inventory showed no attached profile and AWS denied SSM and IAM metadata reads under the available principal.

## Watch out
The owner approved a single-maintainer model because the repository has no independent requester. Require an explicit approval by vreboton, allow owner self-review, disallow bypass, and validate the exact main branch rule before requesting AWS credentials. A command success requires matching immutable release evidence, and a lost result requires inspection before any retry.
