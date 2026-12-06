import * as path from "path";
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import * as apigwInt from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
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
  /** SSM parameter holding {"recipients":[...],"sender":"..."} for the contact form (kept out of this public repo). */
  contactConfigParam?: string;
  /** Attendee API base (…/v1): website talk proposals are forwarded there, the single proposals inbox. */
  attendeeApiUrl?: string;
  /** SSM parameters for the passport (organisers, GitHub client id, sender; the GitHub client secret). Kept out of this public repo. */
  passportConfigParam?: string;
  passportGithubSecretParam?: string;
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
            "default-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com https://avatars.builderprofile.aws.dev; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'",
          override: true,
        },
      },
    });

    // Clean URLs for the passport: /pasaporte and /s/<code> (a stamp's claim link) serve pasaporte.html.
    const rewrite = new cloudfront.Function(this, "PrettyUrls", {
      comment: "Serve pasaporte.html for /pasaporte and /s/<code>",
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`function handler(event) {
  var r = event.request;
  if (r.uri === "/pasaporte" || r.uri === "/pasaporte/" || r.uri === "/passport" || /^\\/s\\/[A-Za-z0-9]{8}\\/?$/.test(r.uri)) r.uri = "/pasaporte.html";
  return r;
}`),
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
        functionAssociations: [{ function: rewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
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

    // Contact form: POST /api/contact -> HTTP API -> Lambda -> DynamoDB + SES email to the organizers.
    const submissions = new dynamodb.Table(this, "Submissions", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN, // people's messages: never deleted with the stack
    });
    const configParam = props.contactConfigParam ?? "/ugmalaga/contact/config";
    const contact = new lambda.Function(this, "Contact", {
      description: "Stores talk proposals / sponsor offers and emails the co-organizers",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/contact"), { exclude: ["test", "test/*"] }),
      timeout: Duration.seconds(10),
      memorySize: 256,
      environment: { TABLE: submissions.tableName, CONFIG_PARAM: configParam, ATTENDEE_API_URL: props.attendeeApiUrl ?? "" },
      logGroup: new logs.LogGroup(this, "ContactLogs", { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY }),
    });
    submissions.grant(contact, "dynamodb:PutItem");
    contact.addToRolePolicy(new iam.PolicyStatement({
      actions: ["ssm:GetParameter"],
      resources: [this.formatArn({ service: "ssm", resource: "parameter", resourceName: configParam.replace(/^\//, "") })],
    }));
    contact.addToRolePolicy(new iam.PolicyStatement({
      actions: ["ses:SendEmail"],
      resources: [this.formatArn({ service: "ses", resource: "identity", resourceName: "*" })],
    }));

    const api = new apigw.HttpApi(this, "Api", { description: "AWS UG Malaga website API (reached through CloudFront)" });
    api.addRoutes({ path: "/api/contact", methods: [apigw.HttpMethod.POST], integration: new apigwInt.HttpLambdaIntegration("ContactInt", contact) });
    // Passport: sign-in, stamps and Builder Center links. One Lambda, one table, same origin as the site (cookies stay first-party).
    const passportTable = new dynamodb.Table(this, "Passport", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN, // people's stamps: never deleted with the stack
    });
    const passportConfig = props.passportConfigParam ?? "/ugmalaga/passport/config";
    const passportGithubSecret = props.passportGithubSecretParam ?? "/ugmalaga/passport/github-secret";
    const passport = new lambda.Function(this, "PassportApi", {
      description: "Passport: sign-in (GitHub, email code), stamps, Builder Center links",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/passport"), { exclude: ["test", "test/*"] }),
      timeout: Duration.seconds(15),
      memorySize: 256,
      environment: { TABLE: passportTable.tableName, CONFIG_PARAM: passportConfig, GITHUB_SECRET_PARAM: passportGithubSecret },
      logGroup: new logs.LogGroup(this, "PassportLogs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    passportTable.grantReadWriteData(passport);
    passport.addToRolePolicy(new iam.PolicyStatement({
      actions: ["ssm:GetParameter"],
      resources: [passportConfig, passportGithubSecret].map((n) => this.formatArn({ service: "ssm", resource: "parameter", resourceName: n.replace(/^\//, "") })),
    }));
    passport.addToRolePolicy(new iam.PolicyStatement({
      actions: ["ses:SendEmail"],
      resources: [this.formatArn({ service: "ses", resource: "identity", resourceName: "*" })],
    }));
    const passportInt = new apigwInt.HttpLambdaIntegration("PassportInt", passport);
    for (const p of ["/api/auth/{proxy+}", "/api/me", "/api/me/{proxy+}", "/api/claim", "/api/claim/{code}", "/api/admin/{proxy+}"]) {
      api.addRoutes({ path: p, methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST], integration: passportInt });
    }

    // Throttle the whole API. A full room claiming a stamp at once is the peak; the contact form has its own bot checks.
    (api.defaultStage!.node.defaultChild as apigw.CfnStage).defaultRouteSettings = { throttlingBurstLimit: 100, throttlingRateLimit: 25 };

    distribution.addBehavior("/api/*", new origins.HttpOrigin(`${api.apiId}.execute-api.${this.region}.amazonaws.com`), {
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: headers,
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
