import { CfnOutput, Duration, Stack, StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";

export interface GithubDeployStackProps extends StackProps {
  /** "owner/repo" allowed to deploy. */
  repo: string;
  /** Branch allowed to deploy. */
  branch: string;
  /**
   * Subject prefix GitHub puts in the token. Repos with immutable subjects use
   * "repo:<owner>@<ownerId>/<repo>@<repoId>"; see GET /repos/{owner}/{repo}/actions/oidc/customization/sub.
   */
  subjectPrefix?: string;
  /** Set when the account already has the GitHub OIDC provider (only one per account is allowed). */
  existingProviderArn?: string;
}

/**
 * Lets GitHub Actions deploy without stored AWS keys: the workflow gets short-lived credentials
 * through OIDC, only from the main branch of this repo, and may only assume the CDK bootstrap roles.
 */
export class GithubDeployStack extends Stack {
  constructor(scope: Construct, id: string, props: GithubDeployStackProps) {
    super(scope, id, props);

    const provider = props.existingProviderArn
      ? iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(this, "GithubOidc", props.existingProviderArn)
      : new iam.OpenIdConnectProvider(this, "GithubOidc", {
          url: "https://token.actions.githubusercontent.com",
          clientIds: ["sts.amazonaws.com"],
        });

    const role = new iam.Role(this, "DeployRole", {
      description: `GitHub Actions deploy role for ${props.repo}`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          // Either subject format, always pinned to this repo's branch.
          "token.actions.githubusercontent.com:sub": [
            ...(props.subjectPrefix ? [`${props.subjectPrefix}:ref:refs/heads/${props.branch}`] : []),
            `repo:${props.repo}:ref:refs/heads/${props.branch}`,
          ],
        },
      }),
    });

    // CDK deploys by assuming its own bootstrap roles; nothing else is granted.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: [`arn:aws:iam::${this.account}:role/cdk-hnb659fds-*`],
      }),
    );

    new CfnOutput(this, "DeployRoleArn", { value: role.roleArn });
  }
}
