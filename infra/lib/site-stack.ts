import * as path from "path";
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as events from "aws-cdk-lib/aws-events";
import * as iam from "aws-cdk-lib/aws-iam";
import * as eventTargets from "aws-cdk-lib/aws-events-targets";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as triggers from "aws-cdk-lib/triggers";
import { Construct } from "constructs";

export interface SiteStackProps extends StackProps {
  /** Optional custom domain, e.g. "awsugmalaga.com". Needs a Route 53 hosted zone for it in this account. */
  domainName?: string;
  /** Meetup group urlname whose events the site shows. */
  meetupGroup?: string;
}

/**
 * Static site: private S3 bucket, read only by CloudFront through Origin Access Control,
 * HTTPS everywhere, security headers, and a deployment that uploads ../site and invalidates the cache.
 */
export class SiteStack extends Stack {
  constructor(scope: Construct, id: string, props: SiteStackProps = {}) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, "SiteBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    let certificate: acm.ICertificate | undefined;
    let zone: route53.IHostedZone | undefined;
    const domainNames = props.domainName ? [props.domainName, `www.${props.domainName}`] : undefined;
    if (props.domainName) {
      zone = route53.HostedZone.fromLookup(this, "Zone", { domainName: props.domainName });
      // CloudFront certificates must live in us-east-1; this stack is deployed there (see bin/app.ts).
      certificate = new acm.Certificate(this, "Certificate", {
        domainName: props.domainName,
        subjectAlternativeNames: [`www.${props.domainName}`],
        validation: acm.CertificateValidation.fromDns(zone),
      });
    }

    const headers = new cloudfront.ResponseHeadersPolicy(this, "SecurityHeaders", {
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, preload: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
        contentSecurityPolicy: {
          contentSecurityPolicy:
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'",
          override: true,
        },
      },
    });

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: "AWS User Group Malaga website",
      defaultRootObject: "index.html",
      domainNames,
      certificate,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100, // North America + Europe edges: cheapest, and covers Málaga
      minimumProtocolVersion: certificate ? cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 : undefined,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        compress: true,
      },
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 404, responsePagePath: "/index.html", ttl: Duration.minutes(5) },
        { httpStatus: 404, responseHttpStatus: 404, responsePagePath: "/index.html", ttl: Duration.minutes(5) },
      ],
    });

    // Files the Meetup sync owns: never uploaded from site/ and never pruned by a deploy.
    const synced = ["events.json", "events/*"];
    const deployment = new s3deploy.BucketDeployment(this, "DeploySite", {
      sources: [s3deploy.Source.asset(path.join(__dirname, "../../site"), { exclude: synced })],
      destinationBucket: bucket,
      exclude: synced,
      distribution,
      distributionPaths: ["/*"],
      prune: true,
    });

    // Meetup sync: reads the group's public pages and writes events.json + event photos to the bucket.
    const meetupSync = new lambda.Function(this, "MeetupSync", {
      description: "Refreshes events.json from the group's public Meetup pages",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/meetup-sync")),
      timeout: Duration.seconds(60),
      memorySize: 256,
      environment: { BUCKET: bucket.bucketName, GROUP_URLNAME: props.meetupGroup ?? "aws-user-group-malaga" },
      logGroup: new logs.LogGroup(this, "MeetupSyncLogs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    bucket.grantPut(meetupSync, "events.json");
    bucket.grantReadWrite(meetupSync, "events/*");
    // ListBucket lets HeadObject on a missing photo return 404 rather than 403.
    meetupSync.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:ListBucket"],
      resources: [bucket.bucketArn], // a public site's file list: nothing secret
    }));

    new events.Rule(this, "MeetupSyncHourly", {
      description: "Refresh events.json every hour",
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [new eventTargets.LambdaFunction(meetupSync, { retryAttempts: 2 })],
    });

    // Run once right after each deploy, so a fresh stack has events immediately.
    new triggers.Trigger(this, "MeetupSyncAfterDeploy", {
      handler: meetupSync,
      executeAfter: [deployment],
      executeOnHandlerChange: true,
    });

    if (zone && props.domainName) {
      const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
      for (const recordName of [props.domainName, `www.${props.domainName}`]) {
        new route53.ARecord(this, `A-${recordName}`, { zone, recordName, target });
        new route53.AaaaRecord(this, `AAAA-${recordName}`, { zone, recordName, target });
      }
    }

    new CfnOutput(this, "SiteUrl", { value: `https://${props.domainName ?? distribution.distributionDomainName}` });
    new CfnOutput(this, "DistributionId", { value: distribution.distributionId });
  }
}
