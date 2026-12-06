# AWS User Group Málaga · website

The website of the AWS User Group Málaga, a free, volunteer-run community for people building on AWS in Málaga and the Costa del Sol. It is a single static page (Spanish first, English toggle) styled after the re:Invent 2026 AWS look, with Boqui, our pixel-art anchovy, swimming through a glyph mosaic.

The whole thing runs on AWS for about the cost of a coffee a year, and the infrastructure is code in this repo.

## Architecture

```
GitHub (push to main)
   │  OIDC, short-lived credentials (no AWS keys stored anywhere)
   ▼
GitHub Actions ──cdk deploy──▶ CloudFormation (us-east-1)
                                 ├─ S3 bucket (private, encrypted, TLS only)
                                 ├─ CloudFront (Origin Access Control, HTTP/2+3, security headers, price class 100)
                                 ├─ BucketDeployment (uploads site/, invalidates the cache)
                                 └─ optional: ACM certificate + Route 53 records for a custom domain
```

| Path | What |
|---|---|
| `site/` | The page: `index.html` and `assets/`. No build step. |
| `infra/lib/site-stack.ts` | Bucket, CloudFront, headers, deployment, optional domain. |
| `infra/lib/github-deploy-stack.ts` | GitHub OIDC provider + a deploy role limited to this repo's `main` branch, which can only assume the CDK bootstrap roles. |
| `.github/workflows/deploy.yml` | Deploys on every push to `main` that touches `site/` or `infra/`. |

## Updating the site

All the content that changes lives in the `SITE` object at the top of the script in `site/index.html`: the Meetup, LinkedIn and contact links, and the next event (date, venue, agenda). Edit, push to `main`, and it is live in about a minute.

## First-time setup (once per AWS account)

```bash
cd infra
npm ci
export AWS_PROFILE=<your profile>
npx cdk bootstrap aws://<account-id>/us-east-1
npx cdk deploy AwsUgMalagaGithubDeploy   # prints DeployRoleArn
npx cdk deploy AwsUgMalagaSite           # prints SiteUrl
gh variable set AWS_DEPLOY_ROLE_ARN --body <DeployRoleArn>
```

If the account already has a GitHub OIDC provider, pass `-c existingOidcProviderArn=<arn>` to the first deploy.

GitHub repos created from late 2026 use **immutable OIDC subjects** (`repo:<owner>@<ownerId>/<repo>@<repoId>:ref:...`). Read yours with `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` and put its `sub_claim_prefix` in `githubSubjectPrefix` in `infra/cdk.json`; otherwise the workflow fails with "Not authorized to perform sts:AssumeRoleWithWebIdentity".

## Custom domain

1. Create (or transfer) a Route 53 hosted zone for the domain in the same account.
2. `gh variable set DOMAIN_NAME --body example.com`, or deploy locally with `-c domainName=example.com`.

The stack then issues the certificate, attaches `example.com` and `www.example.com` to CloudFront and creates the alias records.

## Cost

A static site at meetup-sized traffic stays inside the CloudFront always-free tier (1 TB and 10M requests a month) and S3 pennies. With a custom domain add the Route 53 hosted zone ($0.50 a month) and the domain itself.

## Licence

Code: MIT. The logo and the Boqui artwork are not covered by the licence; see [LICENSE](LICENSE).

---
An independent, volunteer-run user group. Not an official Amazon Web Services site.
