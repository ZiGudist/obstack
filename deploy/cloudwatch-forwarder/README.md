# obstack CloudWatch Logs forwarder

Forwards an AWS CloudWatch Logs subscription-filter delivery to obstack's
`/v1/integrations/cloudwatch` endpoint. One dependency-free file
(`forwarder.mjs`), deployed as a Lambda in **your** AWS account.

**Status, honestly: the forwarder and the route are tested together, with the
format in AWS's documentation and on the same setup the hosted service runs. They
have not been checked in a live AWS account yet.**

## What it does

CloudWatch delivers `{"awslogs": {"data": "<base64(gzip(JSON))>"}}`. This
function undoes that envelope and POSTs the decoded JSON on with your ingest key as
a bearer token. All mapping — timestamps, service naming, attributes — happens in
obstack's ingest service, not here.

- A `CONTROL_MESSAGE` — AWS's reachability probe — is acknowledged and **not**
  forwarded: it is not telemetry anyone sent.
- A large delivery is sent in several requests of at most 4 MB, because the hosted
  service refuses a request over 4.5 MB.
- A non-2xx answer from obstack **throws**, so Lambda runs the delivery again: twice,
  after one and two minutes. Then the logs are lost, unless you gave the function a
  [dead-letter queue or an on-failure destination](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html).
- A line can arrive twice, after a retry or because AWS sent it twice. Both copies
  have the same `aws.cloudwatch.event.id`.
- **No trace context is invented.** CloudWatch's envelope carries none, so these
  logs arrive without trace ids and correlate by time and service, never by a
  trace id guessed out of message text.

## Configuration

Both are required; the function refuses to run without them.

| variable | value |
|---|---|
| `OBSTACK_INGEST_URL` | full route URL: `https://ingest.obstack.dev/v1/integrations/cloudwatch`, or the same path on your own ingest |
| `OBSTACK_API_KEY` | an obstack ingest key (`ok_…`) for the workspace these logs belong to |

## Deploy

Build the zip:

```sh
npm run package   # writes dist/cloudwatch-forwarder.zip
```

Then, with your own account, region and log group, and your key in the
`OBSTACK_API_KEY` variable:

```sh
# 1. a role that can only write logs, which is where the function's own go
aws iam create-role --role-name obstack-cloudwatch-forwarder \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam attach-role-policy --role-name obstack-cloudwatch-forwarder \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole

# 2. create the function. A new role needs a few seconds: if AWS says it cannot
#    be assumed, run this again
aws lambda create-function \
  --function-name obstack-cloudwatch-forwarder \
  --zip-file fileb://dist/cloudwatch-forwarder.zip \
  --role arn:aws:iam::<account-id>:role/obstack-cloudwatch-forwarder \
  --handler forwarder.handler \
  --runtime nodejs24.x \
  --timeout 60 \
  --memory-size 256 \
  --environment "Variables={OBSTACK_INGEST_URL=https://ingest.obstack.dev/v1/integrations/cloudwatch,OBSTACK_API_KEY=$OBSTACK_API_KEY}"

# 3. let CloudWatch Logs invoke it for one log group
aws lambda add-permission \
  --function-name obstack-cloudwatch-forwarder \
  --statement-id obstack-<a-name-for-this-log-group> \
  --principal logs.amazonaws.com \
  --action lambda:InvokeFunction \
  --source-arn "arn:aws:logs:<region>:<account-id>:log-group:<log-group>:*" \
  --source-account <account-id>

# 4. subscribe that log group to it
aws logs put-subscription-filter \
  --log-group-name <log-group> \
  --filter-name obstack \
  --filter-pattern "" \
  --destination-arn arn:aws:lambda:<region>:<account-id>:function:obstack-cloudwatch-forwarder
```

Repeat steps 3 and 4 for each log group, with a new `--statement-id` each time. An
empty `--filter-pattern` forwards everything; narrow it if you want less.

- Keep `--timeout` and `--memory-size`. Lambda's defaults, 3 seconds and 128 MB, are
  too small for a slow answer or a large delivery.
- **Never subscribe the forwarder's own log group**,
  `/aws/lambda/obstack-cloudwatch-forwarder`. Each delivery would cause the next one,
  without end.
- Anyone who may read the function's configuration in your AWS account can read the
  key in it. Use a key that is only for this.

## Test

```sh
npm test
```

Runs against the captured AWS envelope fixture that obstack's own ingest tests
read, so the two halves of this connector cannot drift onto different payloads.
