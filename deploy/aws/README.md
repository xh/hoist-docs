# Hoist Docs on AWS

XH's own hosted server: one Fargate task in its own `hoist-docs` cluster (us-east-1), behind the load
balancer that serves `xh.io`, Toolbox and Jobsite, which terminates HTTPS. It runs the gateway image
each release publishes and fetches each library's index from npm or Maven Central as agents ask for
it, so a new Hoist release needs no redeploy. It keeps nothing: a restart fetches the indexes again.

Agents connect to `https://hoist-docs.xh.io/mcp`. `https://hoist-docs.xh.io/health` lists the
libraries served. Check that all three are there, since it returns 200 even if a fetch failed.

## Releases

The `Deploy Release` workflow copies the new image to ECR as `xh/hoist-docs`, tagged with the version
and `latest`, then redeploys the service. Hotfix releases are not deployed. If only its `deploy` job
fails, re-run that job. To redeploy the current image, with an admin profile:

```bash
aws ecs update-service --region us-east-1 --cluster hoist-docs --service hoist-docs --force-new-deployment
```

## First-time setup

Needs an AWS admin profile: `ToolboxReadWrite` covers only the `toolbox` cluster. The account ID is in
1Password (see `docs/aws-access.md` in the Toolbox repo), and is kept out of this one.

1. **Let GitHub Actions deploy.** Add the `AWS_ACCOUNT_ID` and `AWS_REGION` secrets to this repo. The
   `xh-github-actions-deploy` role needs no change: it already trusts every `xh` repo, and can push to
   any `xh/` image repository and update any ECS service in the account.

2. **Create the cluster, image repository and log group.**

   ```bash
   aws ecs create-cluster --cluster-name hoist-docs
   aws ecr create-repository --repository-name xh/hoist-docs
   aws logs create-log-group --log-group-name /ecs/hoist-docs
   aws logs put-retention-policy --log-group-name /ecs/hoist-docs --retention-in-days 90
   ```

3. **Look up Toolbox's network settings**, to reuse its subnets and public IP setting. The task needs
   outbound HTTPS to npm and Maven Central.

   ```bash
   aws ecs describe-services --cluster toolbox --services toolbox-prod \
       --query 'services[0].[networkConfiguration,loadBalancers]'
   ```

4. **Create the security group**, open on 8081 to the load balancer only.

   ```bash
   aws ec2 create-security-group --group-name xh-hoist-docs-tasks --vpc-id <VPC_ID> \
       --description "Hoist Docs ECS tasks"
   aws ec2 authorize-security-group-ingress --group-id <TASK_SG_ID> --protocol tcp --port 8081 \
       --source-group <LOAD_BALANCER_SG_ID>
   ```

5. **Route the host to it.** If the HTTPS listener's certificate does not cover `hoist-docs.xh.io`,
   add one that does. Then create the target group and listener rule, and a DNS record for the host
   pointing at the load balancer.

   ```bash
   aws elbv2 create-target-group --name hoist-docs --target-type ip --protocol HTTP --port 8081 \
       --vpc-id <VPC_ID> --health-check-path /health --health-check-interval-seconds 60 \
       --health-check-timeout-seconds 30 --unhealthy-threshold-count 5 --healthy-threshold-count 2
   aws elbv2 create-rule --listener-arn <HTTPS_LISTENER_ARN> --priority <UNUSED_PRIORITY> \
       --conditions Field=host-header,Values=hoist-docs.xh.io \
       --actions Type=forward,TargetGroupArn=<TARGET_GROUP_ARN>
   ```

6. **Create the service with no tasks.** The first release after this pushes the image and starts it.

   ```bash
   sed 's/<ACCOUNT_ID>/<the account ID>/' deploy/aws/task-definition.json > /tmp/hoist-docs-task.json
   aws ecs register-task-definition --cli-input-json file:///tmp/hoist-docs-task.json
   aws ecs create-service --cluster hoist-docs --service-name hoist-docs --task-definition hoist-docs \
       --launch-type FARGATE --desired-count 0 --health-check-grace-period-seconds 120 \
       --deployment-configuration 'deploymentCircuitBreaker={enable=true,rollback=true}' \
       --network-configuration 'awsvpcConfiguration={subnets=[<SUBNET_IDS>],securityGroups=[<TASK_SG_ID>],assignPublicIp=<AS_TOOLBOX>}' \
       --load-balancers targetGroupArn=<TARGET_GROUP_ARN>,containerName=hoist-docs,containerPort=8081
   ```

7. **Deploy the cost protection** below, before the first release makes the service public.

8. **Run a release, then test the shutdown once:** redeploy `protection.yaml` with
   `RequestsPer5Minutes=5`, send a few requests to `/health`, and check that the service goes to zero
   tasks and the email arrives. Then deploy it again with `RequestsPer5Minutes=1000` and restart the
   service.

## Access

There is no authentication or rate limiting: anyone can reach the service. `protection.yaml` limits
what abuse can cost. More than 1,000 requests to hoist-docs in 5 minutes sets the service to zero
tasks and sends an email. It counts only hoist-docs requests and can stop only that service, so the
other sites on the load balancer are unaffected.

It needs a server release after 1.1.0, which serves only the 2026-07-28 MCP revision. Before that,
one request can carry up to 100 calls, and the request count says little about traffic.

Once the service exists, deploy it with an admin profile:

```bash
aws cloudformation deploy --region us-east-1 --stack-name hoist-docs-protection \
    --template-file deploy/aws/protection.yaml \
    --parameter-overrides LoadBalancerArn=<LOAD_BALANCER_ARN> TargetGroupArn=<TARGET_GROUP_ARN> \
        AlarmEmail=<EMAIL>
```

Then click the link in the confirmation email, or no email is delivered. The shutdown works either
way.

To restart after a shutdown, wait for the `hoist-docs-requests` alarm to return to OK, or it shuts
the service down again. This needs an admin profile:

```bash
aws ecs update-service --region us-east-1 --cluster hoist-docs --service hoist-docs --desired-count 1
```

## Settings

In `task-definition.json`. After a change, register it as in step 6, then run `update-service` with
`--task-definition hoist-docs`, which picks the newest revision.

- **Memory** is 2 GB, with Node allowed 1.5 GB of heap, to hold `MAX_LOADED_INDEXES=20`. In a test with
  20 indexes, nearly all hoist-react, the largest, the server used 1.5 GB.
- **`MAX_LOADED_INDEXES`** is how many indexes stay in memory, not how many versions can be served.
  The newest version of each library takes a slot. Set too low for the versions in use, the server
  keeps reloading them.
- **Health checks** allow 30 seconds and 5 failures in a row, here and on the target group. Loading an
  index blocks the server for up to 5 seconds on this CPU, so stricter checks restart a busy server,
  which then has to load its indexes again. A hung server takes several minutes to be replaced.
- The task has no AWS permissions (no `taskRoleArn`) and no secrets. It is open to anyone, so keep it
  that way.

Logs are in `/ecs/hoist-docs`, with one `usage` JSON line per tool call.
