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
                                 ├─ Lambda "MeetupSync" (hourly via EventBridge, and after each deploy)
                                 │    reads meetup.com/aws-user-group-malaga → events.json + event photos in the bucket
                                 └─ /api/contact (CloudFront behavior) → HTTP API (throttled) → Lambda "Contact"
                                      → DynamoDB "Submissions" (TTL 18 months) + SES email to the co-organizers
                                 └─ optional: ACM certificate + Route 53 records for a custom domain
```

| Path | What |
|---|---|
| `site/` | The page: `index.html` and `assets/`. No build step. |
| `infra/lib/site-stack.ts` | Bucket, CloudFront, headers, deployment, optional domain. |
| `infra/lib/github-deploy-stack.ts` | GitHub OIDC provider + a deploy role limited to this repo's `main` branch, which can only assume the CDK bootstrap roles. |
| `infra/lambda/meetup-sync/` | The sync: `feed.mjs` parses the group's public Meetup pages (pure, testable), `index.mjs` writes to S3. |
| `infra/lambda/contact/` | Talk proposals, sponsor offers and "help organise" messages from the site form. |
| `infra/scripts/sync-local.mjs` | Writes the same `events.json` and photos into `site/` for local preview. |
| `.github/workflows/deploy.yml` | Deploys on every push to `main` that touches `site/` or `infra/`. |

## Events come from Meetup

Nobody edits events here. Publish the meetup on [Meetup](https://www.meetup.com/aws-user-group-malaga/) and within the hour the site shows it as the next meetup, with date, venue, RSVPs and photo; afterwards it moves to "Meetups anteriores" and counts in the stats.

How: Meetup's API needs OAuth and a Pro plan, and its iCal feed only lists upcoming events. The public group pages embed every event in their Next.js data (`__NEXT_DATA__` → Apollo cache), so the `MeetupSync` Lambda reads those pages hourly, copies each event photo once into `events/img/`, and writes `events.json` (cached 5 minutes). If Meetup changes its page format and nothing parses, the Lambda fails without touching the last good `events.json`. The site deploy never uploads or prunes `events.json` and `events/`.

Preview locally:

```bash
node infra/scripts/sync-local.mjs      # writes site/events.json and site/events/img (gitignored)
python3 -m http.server -d site 8000    # open http://localhost:8000
```

## Contact form

"Envía tu propuesta", "Hablemos", "Escríbenos" and the footer "Contacto" open one on-site form (talk / sponsor / help organise). It posts to `/api/contact` on the same CloudFront, so the page's CSP stays `'self'`. The Lambda validates the input, stores it in DynamoDB (kept 18 months) and emails the co-organizers with Reply-To set to the sender. Bots are filtered with a hidden field and a minimum fill time; API Gateway throttles to 2 req/s (burst 10).

Recipients and sender are **not in this repo**. They live in SSM:

```bash
aws ssm put-parameter --name /ugmalaga/contact/config --type String --overwrite \
  --value '{"recipients":["organizer1@example.com","organizer2@example.com"],"sender":"AWS UG Málaga web <organizer1@example.com>"}'
```

(SSM reserves names starting with "aws", hence `/ugmalaga/...`.) While SES is in sandbox, every recipient and the sender must be verified identities: `aws sesv2 create-email-identity --email-identity <address>`, then click the email.

## Updating the rest

The other content that changes lives in the `SITE` object at the top of the script in `site/index.html` (LinkedIn and contact links, talk topics, stickers). Edit, push to `main`, and it is live in about a minute.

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

## Attendee API

`AwsUgMalagaApi` is a small HTTP API for attendees, used by the [`awsugm` CLI](cli/) and, later, an MCP server. It is an API Gateway HTTP API in front of one Node 22 Lambda (arm64) and one DynamoDB table. It reads events from the site's own `events.json` and never writes to the site.

| Route | What |
|---|---|
| `GET /v1/group`, `/v1/events?when=upcoming\|past\|all`, `/v1/events/next`, `/v1/events/{id}`, `/v1/search?q=` | Public, read-only |
| `POST /v1/proposals` | Talk proposals: stored, then published to the `TalkProposals` SNS topic |
| `GET /v1/live/{code}`, `/v1/live/{code}/questions` | Live session status and Q&A ranked by votes |
| `POST /v1/live/{code}/checkin\|questions\|questions/{id}/vote\|raffle` | Need the 6-character code shown on screen and an `x-attendee-id` header (the CLI generates one) |
| `/v1/admin/...` | Organisers only (`Authorization: Bearer <token>`): start or close a session, draw the raffle, hide questions, list proposals |

**Privacy:** there are no accounts. Attendee ids are stored only as hashes, live data is deleted by DynamoDB TTL 48 h after a session closes, and names are optional except for the raffle. The limits are 5 questions per person per session, 280 characters per question, and stage throttling of 25 rps with bursts of 50.

**One-off setup after the first deploy:**

```bash
# Organiser token (Secrets Manager, generated by CDK) -> CLI, without printing it
aws secretsmanager get-secret-value --secret-id <AdminSecretArn output> --query SecretString --output text | awsugm admin token -
# Get talk proposals by email (confirm the subscription email)
aws sns subscribe --topic-arn <ProposalsTopicArn output> --protocol email --notification-endpoint <your email>
```

The stack deploys from the same workflow as the site, as a separate step. To try it locally without AWS: `node infra/lambda/api/dev-server.mjs` (admin token `dev`), then `AWSUGM_API=http://127.0.0.1:8787/v1 node cli/bin/awsugm.mjs`. Tests: `node --test infra/lambda/api/test/*.test.mjs cli/test/*.test.mjs`.

The site's CSP has no `connect-src`, so pages must not call this API directly yet. If the website ever needs it, serve the API under the same CloudFront distribution (for example at `/api/v1/*`, which doesn't clash with `/api/contact`) or add `connect-src`.

## Custom domain

1. Create (or transfer) a Route 53 hosted zone for the domain in the same account.
2. `gh variable set DOMAIN_NAME --body example.com`, or deploy locally with `-c domainName=example.com`.

The stack then issues the certificate, attaches `example.com` and `www.example.com` to CloudFront and creates the alias records.

## Cost

A static site at meetup-sized traffic stays inside the CloudFront always-free tier (1 TB and 10M requests a month) and S3 pennies. The sync Lambda runs 720 times a month for a few seconds each, well inside the Lambda free tier. With a custom domain add the Route 53 hosted zone ($0.50 a month) and the domain itself.

## Licence

Code: MIT. The logo and the Boqui artwork are not covered by the licence; see [LICENSE](LICENSE).

---
An independent, volunteer-run user group. Not an official Amazon Web Services site.
