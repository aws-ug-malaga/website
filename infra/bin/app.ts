#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { ApiStack } from "../lib/api-stack";
import { GithubDeployStack } from "../lib/github-deploy-stack";
import { SiteStack } from "../lib/site-stack";

const app = new App();

// us-east-1 so a custom-domain certificate can sit in the same stack as CloudFront.
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" };

// The deployed attendee API (AwsUgMalagaApi ApiUrl output); website talk proposals are forwarded there.
const attendeeApiUrl: string = app.node.tryGetContext("attendeeApiUrl") || "https://22kre80udc.execute-api.us-east-1.amazonaws.com/v1";

const domainName: string | undefined = app.node.tryGetContext("domainName") || undefined;

new SiteStack(app, "AwsUgMalagaSite", { env, domainName, meetupGroup: app.node.tryGetContext("meetupGroup") || undefined, contactConfigParam: app.node.tryGetContext("contactConfigParam") || undefined, attendeeApiUrl });

// Attendee API (awsugm CLI / MCP). Reads events.json from the public site, so it doesn't depend on the site stack.
new ApiStack(app, "AwsUgMalagaApi", {
  env,
  siteUrl: app.node.tryGetContext("siteUrl") || "https://d3vlo92j3y9mzv.cloudfront.net",
  extraOrigins: ["https://awsugmalaga.es", "https://www.awsugmalaga.es"],
});

new GithubDeployStack(app, "AwsUgMalagaGithubDeploy", {
  env,
  repo: app.node.tryGetContext("githubRepo") ?? "hugojm/aws-ug-malaga-website",
  branch: "main",
  subjectPrefix: app.node.tryGetContext("githubSubjectPrefix") || undefined,
  existingProviderArn: app.node.tryGetContext("existingOidcProviderArn") || undefined,
});

Tags.of(app).add("project", "aws-ug-malaga-website");
