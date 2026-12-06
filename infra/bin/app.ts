#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { GithubDeployStack } from "../lib/github-deploy-stack";
import { SiteStack } from "../lib/site-stack";

const app = new App();

// us-east-1 so a custom-domain certificate can sit in the same stack as CloudFront.
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" };

const domainName: string | undefined = app.node.tryGetContext("domainName") || undefined;

new SiteStack(app, "AwsUgMalagaSite", { env, domainName, meetupGroup: app.node.tryGetContext("meetupGroup") || undefined, contactConfigParam: app.node.tryGetContext("contactConfigParam") || undefined });

new GithubDeployStack(app, "AwsUgMalagaGithubDeploy", {
  env,
  repo: app.node.tryGetContext("githubRepo") ?? "hugojm/aws-ug-malaga-website",
  branch: "main",
  subjectPrefix: app.node.tryGetContext("githubSubjectPrefix") || undefined,
  existingProviderArn: app.node.tryGetContext("existingOidcProviderArn") || undefined,
});

Tags.of(app).add("project", "aws-ug-malaga-website");
