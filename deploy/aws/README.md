# Sydney deployment IAM and SSM templates

Use the [approved GitHub Actions SSM runbook](../../docs/deployment/github-actions-ssm.md) before applying these templates. Render the exact account, region and instance placeholders in local copies. Create `RaceBib-DeployApprovedRelease` separately from the legacy document. Keep the role read-only for initial validation and leave the production deployment switch unset until owner approval. The repository change applies no AWS configuration.
