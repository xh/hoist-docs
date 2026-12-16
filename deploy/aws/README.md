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

## What is in AWS

Changing any of it needs an AWS admin profile: `ToolboxReadWrite` covers only the `toolbox` cluster.
The account ID is in 1Password (see `docs/aws-access.md` in the Toolbox repo), and is kept out of this
repo.

| Resource | Name |
|---|---|
| ECS cluster, service and task definition | `hoist-docs` |
| ECR image repository | `xh/hoist-docs` |
| Log group, kept for 90 days | `/ecs/hoist-docs` |
| Security group, open on 8081 to the load balancer only | `xh-hoist-docs-tasks` |
| Target group, and rule 40 on the HTTPS listener of `xhio-lb-prod` | `hoist-docs` |
| DNS record, in the public `xh.io` zone | `hoist-docs.xh.io` |
| CloudFormation stack for the automatic shutdown | `hoist-docs-protection` |
| Role GitHub Actions deploys with, shared by XH's repos | `xh-github-actions-deploy` |

## Access

There is no authentication or rate limiting: anyone can reach the service. `protection.yaml` limits
what abuse can cost. More than 1,000 requests to hoist-docs in 5 minutes sets the service to zero
tasks and sends an email. It counts only hoist-docs requests and can stop only that service, so the
other sites on the load balancer are unaffected.

After a change to `protection.yaml`, deploy it as below. To change the limit or the address alerts go
to, add `--parameter-overrides RequestsPer5Minutes=<N>` or `AlarmEmail=<EMAIL>`. A new address gets no
alerts until someone clicks the link AWS emails it.

```bash
aws cloudformation deploy --region us-east-1 --stack-name hoist-docs-protection \
    --template-file deploy/aws/protection.yaml
```

To restart after a shutdown, wait for the `hoist-docs-requests` alarm to return to OK, or it shuts
the service down again. This needs an admin profile:

```bash
aws ecs update-service --region us-east-1 --cluster hoist-docs --service hoist-docs --desired-count 1
```

## Settings

In `task-definition.json`. A release does not apply changes to this file. After editing it, register
it and point the service at the new revision:

```bash
sed 's/<ACCOUNT_ID>/<the account ID>/' deploy/aws/task-definition.json > /tmp/hoist-docs-task.json
aws ecs register-task-definition --region us-east-1 --cli-input-json file:///tmp/hoist-docs-task.json
aws ecs update-service --region us-east-1 --cluster hoist-docs --service hoist-docs --task-definition hoist-docs
```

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
