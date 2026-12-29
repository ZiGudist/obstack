// The ONE connector card / category / connect-step definition, used by BOTH
// modes (D204): live surfaces may not import card copy from `@/mock/*`, and two
// definitions of the same product claim WILL diverge. `@/mock/connectors` keeps
// only the fabricated `connectedSources` demo rows (D208).
//
// Every command below names an artifact that exists in this repo or in
// `deploy/compose/docker-compose.yml` — asserted by `connectors.test.ts`, not
// by review. Nothing here promises a chart repository or a published collector
// image, because there is none.
//
// The ingest addresses are PLACEHOLDERS substituted at render (D281 — the
// same mechanism API_KEY_PLACEHOLDER already established): a snippet baked at
// module scope would freeze the loopback defaults into a deployment whose
// operator configured `OBSTACK_PUBLIC_OTLP_*` overrides (D266/D277), handing
// them an address nothing on their deployment listens on. The modal receives
// the server-resolved pair as props and substitutes; with no override the
// substitution yields the same loopback strings every checkout has always
// shown (D215's one definition survives — the defaults still live in
// `@/lib/ingest-endpoint`, resolved through `@/server/ingest-endpoint`).

import { GITHUB_ACTIONS_DEPLOY_STEP } from "@/lib/change-types";

export type ConnectorCategory =
  | "Cloud"
  | "PaaS"
  | "Servers & containers"
  | "Databases"
  | "LLM & AI"
  | "Queues & Events"
  | "CI/CD";

export interface ConnectStep {
  title: string;
  body?: string;
  snippet?: string;
}

export interface Connector {
  slug: string;
  name: string;
  category: ConnectorCategory;
  /**
   * `available`: we ran it with the real software and read the stored data back.
   * `coming-soon`: not yet. With a `guide`, it is built and tested, but nobody
   * has tried it with a live account, and its page says so. A reader can follow it
   * today, so nothing on the screen calls it "soon".
   */
  status: "available" | "coming-soon";
  /** The connector's own docs page, as the docs write it: `/docs/…`. */
  guide?: string;
  blurb: string;
  /** two-letter mark rendered in mono */
  mark: string;
  markColor: string; // css color token value
  connectSteps?: ConnectStep[];
}

/** `guide` on the in-app docs mount, so a reader stays inside the app. */
export function guideHref(guide: string): string {
  return `/app${guide}`;
}

/**
 * Where a card's config file is downloaded from. The file itself is
 * `deploy/collector/connectors/<slug>.yaml` in this repo.
 */
const CONFIG = "https://raw.githubusercontent.com/ZiGudist/obstack/master/deploy/collector/connectors";

/**
 * The token slot in every snippet. A key issued in the product is shown once
 * and is unrecoverable afterwards (D98), so the definition carries a literal
 * placeholder and the rendering surface interpolates a real token against this
 * exact string (D210 — ConnectModal never issues a key of its own).
 *
 * It appears ONLY in cards that target this deployment's ingest, which every
 * available one does. (D214 left Kubernetes out while that card installed the Helm
 * chart, whose own ingest would answer a key from here with a 401.)
 */
export const API_KEY_PLACEHOLDER = "<OBSTACK_API_KEY>";

/**
 * D281: endpoint slots, substituted by ConnectModal at render with the
 * server-resolved pair — never rendered as literals. A step whose snippet
 * carries a placeholder for a protocol the deployment does not publish is
 * rendered as an honest absence instead of its snippet (D282).
 */
export const OTLP_HTTP_PLACEHOLDER = "<OBSTACK_OTLP_HTTP_ENDPOINT>";
export const OTLP_GRPC_PLACEHOLDER = "<OBSTACK_OTLP_GRPC_ENDPOINT>";

export type ModalEndpoints = { http: string | null; grpc: string | null };

/**
 * D281/D282: substitute the endpoint placeholders with the server-resolved
 * pair, or name the honest absence when a step's snippet needs a protocol the
 * deployment does not publish — never a rendered placeholder, never a
 * loopback default beside a configured public endpoint, never an empty value.
 */
export function resolveStepSnippet(
  snippet: string,
  endpoints: ModalEndpoints,
): { code: string } | { absence: string } {
  if (snippet.includes(OTLP_HTTP_PLACEHOLDER) && !endpoints.http) {
    return {
      absence:
        "This deployment does not publish an HTTP OTLP endpoint — set OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT on the web workload to render this step.",
    };
  }
  if (snippet.includes(OTLP_GRPC_PLACEHOLDER) && !endpoints.grpc) {
    return {
      absence:
        "There is no gRPC address here. Send over HTTP, as in the step above. If you run obstack yourself, set OBSTACK_PUBLIC_OTLP_GRPC_ENDPOINT on the web app and this step shows it.",
    };
  }
  return {
    code: snippet
      .replaceAll(OTLP_HTTP_PLACEHOLDER, endpoints.http ?? "")
      .replaceAll(OTLP_GRPC_PLACEHOLDER, endpoints.grpc ?? ""),
  };
}

/**
 * Does this connector's flow target THIS deployment's ingest, i.e. does any of
 * its snippets carry the token slot? Only those cards get the issue-a-key line.
 */
export const connectors: Connector[] = [
  /* ---------- available ---------- */
  {
    slug: "otlp",
    name: "OpenTelemetry (OTLP)",
    category: "Servers & containers",
    status: "available",
    blurb: "Any OTel SDK or collector. Point your exporter at obstack — done.",
    mark: "OT",
    markColor: "var(--color-api)",
    connectSteps: [
      {
        title: "Point your exporter at ingest",
        body: "Works with any language's OTel SDK or an existing collector. Keep the %20 in the last line: with a plain space there, the header is dropped.",
        snippet: `OTEL_EXPORTER_OTLP_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"\nOTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"\nOTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20${API_KEY_PLACEHOLDER}"`,
      },
      {
        // D208 ground for the copy change: a port in the title is a product
        // claim, wrong the moment an override names another address — the
        // step stays protocol-named, the address lives in the snippet.
        title: "Or gRPC",
        body: "The same data over the other protocol, for an exporter that already uses gRPC.",
        snippet: `OTEL_EXPORTER_OTLP_ENDPOINT="${OTLP_GRPC_PLACEHOLDER}"\nOTEL_EXPORTER_OTLP_PROTOCOL="grpc"\nOTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20${API_KEY_PLACEHOLDER}"`,
      },
    ],
  },
  {
    slug: "linux-server",
    name: "Linux server",
    category: "Servers & containers",
    status: "available",
    guide: "/docs/guides/linux-server",
    blurb: "Processor, memory, disks, network and uptime of a server, from one small collector on it.",
    mark: "LX",
    markColor: "var(--color-infra)",
    connectSteps: [
      {
        title: "Set the variables",
        body: "On the server, which needs Docker. The host.name keeps your servers apart: two with the same name are one server to obstack.",
        snippet: `export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="host.name=$(hostname)"`,
      },
      {
        title: "Start the collector",
        body: "One on each server, and only one. It reads the kernel's own numbers every 30 seconds. It sees the server's disks read-only, and without them it would measure its own container.",
        snippet: `curl -fsSLO ${CONFIG}/linux-server.yaml

docker run -d --name obstack-server --restart unless-stopped \\
  --network host --log-driver local \\
  -v "$PWD/linux-server.yaml:/etc/otelcol-contrib/config.yaml:ro" \\
  -v /:/hostfs:ro \\
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY -e OTEL_RESOURCE_ATTRIBUTES \\
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
      {
        title: "Open Infrastructure",
        body: "After a minute the server is in the list there. The full guide has an alert for a disk that fills up and one for a server that goes quiet, and leads on to what its Docker containers use.",
      },
    ],
  },
  {
    slug: "kubernetes",
    name: "Kubernetes",
    category: "Servers & containers",
    status: "available",
    guide: "/docs/guides/monitor-kubernetes",
    blurb: "One file for a cluster you already have: nodes, pods, restarts, limits, events and container logs.",
    mark: "K8",
    markColor: "var(--color-infra)",
    connectSteps: [
      {
        title: "Give the cluster your key",
        body: "The nodes have to reach the address, so localhost does not work here. If obstack itself runs in this cluster from its Helm chart, stop: it brings this collector, and a second one stores everything twice.",
        snippet: String.raw`export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"

kubectl create namespace obstack-monitor
kubectl create secret generic obstack --namespace obstack-monitor \
  --from-literal=endpoint="$OBSTACK_INGEST_ENDPOINT" \
  --from-literal=api-key="$OBSTACK_COLLECTOR_API_KEY"`,
      },
      {
        title: "Add the collector",
        body: "One pod on each node, and one for the whole cluster. They read, and change nothing. After a minute your nodes and pods are in Infrastructure.",
        snippet: `kubectl apply -f ${CONFIG}/kubernetes.yaml
kubectl get pods --namespace obstack-monitor`,
      },
      {
        title: "Choose whose logs to send",
        body: "Without this it sends the logs of every namespace, and clusters write a lot. On the hosted service every line is an event. Put your own namespaces in; one alone goes without the braces.",
        snippet: String.raw`kubectl set env daemonset/obstack-node --namespace obstack-monitor \
  OBSTACK_LOG_NAMESPACES='{shop,payments}'`,
      },
    ],
  },
  {
    slug: "docker",
    name: "Docker",
    category: "Servers & containers",
    status: "available",
    blurb: "One collector container that tails other containers' Docker logs and ships them as OTLP.",
    mark: "DK",
    markColor: "var(--color-api)",
    connectSteps: [
      {
        title: "Bring up the collector profile",
        body: "Not a bare `docker compose --profile collector up`: filelog's include and exclude are keyed by container ID, and up.sh resolves those IDs before starting the collector.",
        snippet: `OBSTACK_COLLECTOR_API_KEY=${API_KEY_PLACEHOLDER} bash deploy/collector/up.sh`,
      },
      {
        title: "Logs flow automatically",
        body: "The collector runs deploy/collector/config.compose.yaml on otel/opentelemetry-collector-k8s:0.158.0, tails Docker's own json-file container logs, and ships them as OTLP logs. filelog's include is deliberately scoped to the container IDs up.sh resolves rather than the host-wide glob (it shares your Docker daemon) — widen it in config.compose.yaml to tail your own containers. The collector's own OTLP ports come up on 127.0.0.1:5317 (gRPC) and 127.0.0.1:5318 (HTTP).",
      },
      {
        title: "Skip a container that already exports OTLP",
        body: "A container whose SDK ships logs over OTLP should not also have its stdout tailed, or the same line lands twice. up.sh excludes the demo container for exactly this reason — see deploy/collector/README.md.",
      },
    ],
  },
  // The commands below are the ones in each card's guide, character for
  // character (`connectors.test.ts`), so a reader who moves from one to the
  // other never finds a second version.
  {
    slug: "syslog",
    name: "Syslog",
    category: "Servers & containers",
    status: "available",
    guide: "/docs/guides/syslog",
    blurb: "Routers, firewalls, NAS boxes, hypervisors and old servers, through one small collector on your network.",
    mark: "SY",
    markColor: "var(--color-pod)",
    connectSteps: [
      {
        title: "Set the variables",
        body: "On a machine with Docker, in the same private network as your devices. SYSLOG_ADDRESS is that machine's private address. Syslog has no password, so the ports open there and nowhere else.",
        snippet: `export SYSLOG_ADDRESS="192.168.1.10"
export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"`,
      },
      {
        title: "Start the collector",
        body: "A firewall can write a line for every connection, and each one is an event. SYSLOG_DROP_LEVELS and SYSLOG_DROP_LINES leave out what you don't want. The full guide has both, with values for the usual firewalls.",
        snippet: String.raw`curl -fsSLO ${CONFIG}/syslog.yaml

test -n "$SYSLOG_ADDRESS" && docker run -d --name obstack-syslog --restart unless-stopped --log-driver local \
  -p "$SYSLOG_ADDRESS:514:5514/udp" \
  -p "$SYSLOG_ADDRESS:514:5514/tcp" \
  -p "$SYSLOG_ADDRESS:601:5601/tcp" \
  --dns-opt timeout:1 --dns-opt attempts:1 \
  -v "$PWD/syslog.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -e SYSLOG_DROP_LEVELS -e SYSLOG_DROP_LINES \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY \
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
      {
        title: "Point a device at it",
        body: "Set the remote syslog server of the device to that address, port 514 over UDP. This line sends a first one from any Linux machine. After some seconds it is in Logs. The guide has the settings for rsyslog, syslog-ng and the usual routers, firewalls and NAS boxes.",
        snippet: `logger -n 192.168.1.10 -P 514 -d -t test "hello from syslog"`,
      },
    ],
  },
  {
    slug: "nginx",
    name: "NGINX",
    category: "Servers & containers",
    status: "available",
    guide: "/docs/connectors/nginx",
    blurb: "Access logs, error logs and connection counts, from one small collector on the server.",
    mark: "NX",
    markColor: "var(--color-ok)",
    connectSteps: [
      {
        title: "Let NGINX show its numbers",
        body: "Put this in a new file, /etc/nginx/conf.d/status.conf, and reload NGINX. Only programs on this server can read it.",
        snippet: `server {
    listen 127.0.0.1:8081;
    access_log off;
    location = /nginx_status {
        stub_status;
    }
}`,
      },
      {
        title: "Set the variables",
        body: "On the server, which needs Docker. The logs hold the IP addresses of your visitors: to leave those out, set NGINX_HIDE_ADDRESSES and NGINX_HIDE_QUERIES to true. NGINX_DROP_LINES leaves out whole lines, and NGINX_STATUS_URL is only for another address than the one above. The guide has all four.",
        snippet: `export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=nginx,host.name=$(hostname)"`,
      },
      {
        title: "Start the collector",
        body: "Run one for each NGINX, and only one. Open a page of your site: some seconds later the request is in Logs, under the service nginx. On the hosted service every line is an event.",
        snippet: String.raw`curl -fsSLO ${CONFIG}/nginx.yaml

docker run -d --name obstack-nginx --restart unless-stopped \
  --network host --user 0:0 --cap-drop ALL --cap-add DAC_READ_SEARCH \
  -v "$PWD/nginx.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -v /var/log/nginx:/var/log/nginx:ro \
  -v obstack-nginx:/var/lib/otelcol \
  -e NGINX_STATUS_URL -e NGINX_DROP_LINES \
  -e NGINX_HIDE_ADDRESSES -e NGINX_HIDE_QUERIES \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY -e OTEL_RESOURCE_ATTRIBUTES \
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
    ],
  },
  {
    slug: "redis",
    name: "Redis",
    category: "Databases",
    status: "available",
    guide: "/docs/connectors/redis",
    blurb: "Memory, evictions, cache misses, commands and restarts, from one small collector.",
    mark: "RS",
    markColor: "var(--color-err)",
    connectSteps: [
      {
        title: "Create a Redis user",
        body: "Run this where redis-cli can sign in as an admin. The user can run INFO and nothing else. Then save it with ACL SAVE or CONFIG REWRITE, or it is gone when Redis restarts.",
        snippet: String.raw`export REDIS_PASSWORD="$(openssl rand -hex 32)"

redis-cli ACL SETUSER obstack_monitor on ">$REDIS_PASSWORD" \
  resetkeys resetchannels -@all +info '+client|setinfo'`,
      },
      {
        title: "Set the variables",
        body: "On a machine with Docker that can reach Redis. REDIS_PASSWORD is the one from step 1. It crosses the network in the clear unless you turn TLS on, which the guide explains. OTEL_RESOURCE_ATTRIBUTES says what this Redis is.",
        snippet: `export REDIS_ENDPOINT="redis.internal:6379"
export REDIS_USERNAME="obstack_monitor"
export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=session-cache,deployment.environment.name=production"`,
      },
      {
        title: "Start the collector",
        body: "Run one for each Redis server, and only one: two count everything twice. After a minute, redis.uptime is in Explore.",
        snippet: String.raw`curl -fsSLO ${CONFIG}/redis.yaml

docker run -d --name obstack-redis --restart unless-stopped \
  -v "$PWD/redis.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -e REDIS_ENDPOINT -e REDIS_USERNAME -e REDIS_PASSWORD \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY \
  -e OTEL_RESOURCE_ATTRIBUTES \
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
    ],
  },
  {
    slug: "postgres",
    name: "PostgreSQL",
    category: "Databases",
    status: "available",
    guide: "/docs/connectors/postgres",
    blurb: "Connections, commits, deadlocks, table sizes and replication lag, from one small collector.",
    mark: "PG",
    markColor: "var(--color-api)",
    connectSteps: [
      {
        title: "Create a Postgres user",
        body: "Run this in psql as an admin. The last line asks for the password: use letters and digits only, and put it in your secret store. The user can read statistics and the text of running statements, not your tables.",
        snippet: String.raw`CREATE ROLE obstack_monitor LOGIN;
GRANT pg_read_all_stats TO obstack_monitor;
\password obstack_monitor`,
      },
      {
        title: "Set the variables",
        body: "On a machine with Docker that can reach Postgres. Load POSTGRES_PASSWORD from your secret store too. POSTGRES_DATABASES names the databases to watch; empty means all of them. OTEL_RESOURCE_ATTRIBUTES says what this Postgres is.",
        snippet: `export POSTGRES_ENDPOINT="db.internal:5432"
export POSTGRES_USERNAME="obstack_monitor"
export POSTGRES_DATABASES="app,billing"
export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=orders-postgres,deployment.environment.name=production"`,
      },
      {
        title: "Start the collector",
        body: "Run one for each Postgres server, and only one: two count everything twice. After a minute, postgresql.connection.max is in Explore. The collector connects over TLS; for your own certificate authority or a server without TLS, see the guide.",
        snippet: String.raw`curl -fsSLO ${CONFIG}/postgres.yaml

docker run -d --name obstack-postgres --restart unless-stopped \
  -v "$PWD/postgres.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -e POSTGRES_ENDPOINT -e POSTGRES_USERNAME -e POSTGRES_PASSWORD \
  -e POSTGRES_DATABASES \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY \
  -e OTEL_RESOURCE_ATTRIBUTES \
  otel/opentelemetry-collector-contrib:0.158.0 \
  --config=/etc/otelcol-contrib/config.yaml \
  --feature-gates=receiver.postgresql.useOTelSemconv`,
      },
    ],
  },
  {
    slug: "mysql",
    name: "MySQL",
    category: "Databases",
    status: "available",
    guide: "/docs/connectors/mysql",
    blurb: "Connections, slow queries, buffer pool, row locks and replication lag of MySQL or MariaDB, from one small collector.",
    mark: "MY",
    markColor: "var(--color-api)",
    connectSteps: [
      {
        title: "Create a MySQL user",
        body: "Run this where mysql can sign in as an admin, and put the password in your secret store. The user can read statistics, not your tables. MySQL keeps one example of each kind of statement in them, with its values. The collector does not send it. A replica and MariaDB need one more right each, which the guide has.",
        snippet: String.raw`export MYSQL_PASSWORD="$(openssl rand -hex 32)"

mysql -u root -p <<SQL
CREATE USER 'obstack_monitor'@'%' IDENTIFIED BY '$MYSQL_PASSWORD' WITH MAX_USER_CONNECTIONS 3;
GRANT SELECT ON performance_schema.table_io_waits_summary_by_table TO 'obstack_monitor'@'%';
GRANT SELECT ON performance_schema.table_io_waits_summary_by_index_usage TO 'obstack_monitor'@'%';
GRANT SELECT ON performance_schema.table_lock_waits_summary_by_table TO 'obstack_monitor'@'%';
GRANT SELECT ON performance_schema.events_statements_summary_by_digest TO 'obstack_monitor'@'%';
SQL`,
      },
      {
        title: "Set the variables",
        body: "On a machine with Docker that can reach MySQL. MYSQL_PASSWORD is the one from step 1. OTEL_RESOURCE_ATTRIBUTES says what this MySQL is.",
        snippet: `export MYSQL_ENDPOINT="db.internal:3306"
export MYSQL_USERNAME="obstack_monitor"
export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=orders-mysql,deployment.environment.name=production"`,
      },
      {
        title: "Start the collector",
        body: "Run one for each MySQL server, and only one: two count everything twice. After a minute, mysql.uptime is in Explore. The connection is not encrypted unless you ask for it; for TLS, or MySQL on the same machine, see the guide.",
        snippet: String.raw`curl -fsSLO ${CONFIG}/mysql.yaml

docker run -d --name obstack-mysql --restart unless-stopped \
  -v "$PWD/mysql.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -e MYSQL_ENDPOINT -e MYSQL_USERNAME -e MYSQL_PASSWORD \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY \
  -e OTEL_RESOURCE_ATTRIBUTES \
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
    ],
  },
  {
    slug: "mongodb",
    name: "MongoDB",
    category: "Databases",
    status: "available",
    guide: "/docs/connectors/mongodb",
    blurb: "Operations, connections, cache, sizes and restarts from your own MongoDB servers.",
    mark: "MG",
    markColor: "var(--color-infra)",
    connectSteps: [
      {
        title: "Create a MongoDB user",
        body: "Run this in mongosh as an admin, on the primary of a replica set. It asks for a password: put it in your secret store. The user can read counters, sizes and names, not your documents.",
        snippet: String.raw`use admin

db.createRole({
  role: "obstackMonitor",
  roles: [],
  privileges: [
    { resource: { cluster: true }, actions: ["serverStatus", "listDatabases", "top"] },
    { resource: { db: "", collection: "" }, actions: ["dbStats", "indexStats"] },
    { resource: { db: "config", collection: "" }, actions: ["dbStats", "indexStats"] },
    { resource: { db: "local", collection: "" }, actions: ["dbStats", "indexStats"] }
  ]
})

db.createUser({
  user: "obstack_monitor",
  pwd: passwordPrompt(),
  roles: ["obstackMonitor"]
})`,
      },
      {
        title: "Set the variables",
        body: "On a machine with Docker that can reach MongoDB. Load MONGODB_PASSWORD from your secret store too. Set MONGODB_TLS_INSECURE to true only if your server does not use TLS. OTEL_RESOURCE_ATTRIBUTES says what this server is.",
        snippet: `export MONGODB_ENDPOINT="mongo-1.internal:27017"
export MONGODB_USERNAME="obstack_monitor"
export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=orders-db,deployment.environment.name=production"`,
      },
      {
        title: "Start the collector",
        body: "Run one for each MongoDB server, and one for each member of a replica set. Two on the same server count everything twice. After two minutes, mongodb.uptime is in Explore.",
        snippet: String.raw`curl -fsSLO ${CONFIG}/mongodb.yaml

docker run -d --name obstack-mongodb --restart unless-stopped \
  -v "$PWD/mongodb.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -e MONGODB_ENDPOINT -e MONGODB_USERNAME -e MONGODB_PASSWORD \
  -e MONGODB_TLS_INSECURE \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY \
  -e OTEL_RESOURCE_ATTRIBUTES \
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
    ],
  },
  {
    slug: "kafka",
    name: "Kafka",
    category: "Queues & Events",
    status: "available",
    guide: "/docs/connectors/kafka",
    blurb: "Consumer lag, offsets, replicas and brokers, read by one small collector.",
    mark: "KF",
    markColor: "var(--color-tool)",
    connectSteps: [
      {
        title: "Download the config file",
        body: "If your cluster has a sign-in, first create a user that can only describe topics and groups, and switch the sign-in on in this file. That is step 2 of the full guide.",
        snippet: `curl -fsSLO ${CONFIG}/kafka.yaml`,
      },
      {
        title: "Set the variables",
        body: "On a machine with Docker that can reach every broker at the address it advertises. With a sign-in, also load KAFKA_USERNAME and KAFKA_PASSWORD from your secret store. If your brokers use TLS, set KAFKA_TLS_INSECURE to false. OTEL_RESOURCE_ATTRIBUTES says what this cluster is.",
        snippet: `export KAFKA_BROKERS="kafka-1.internal:9092,kafka-2.internal:9092"
export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=orders-kafka,deployment.environment.name=production"`,
      },
      {
        title: "Start the collector",
        body: "Run one for the whole cluster, however many brokers it has. After a minute, kafka.consumer_group.lag_sum is in Explore.",
        snippet: String.raw`docker run -d --name obstack-kafka --restart unless-stopped \
  -v "$PWD/kafka.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -e KAFKA_BROKERS -e KAFKA_USERNAME -e KAFKA_PASSWORD -e KAFKA_TLS_INSECURE \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY \
  -e OTEL_RESOURCE_ATTRIBUTES \
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
    ],
  },
  {
    slug: "github-actions",
    name: "GitHub Actions",
    category: "CI/CD",
    status: "available",
    guide: "/docs/connectors/github-actions",
    blurb: "Deploy markers on your changes timeline and on each service's page, from one workflow step.",
    mark: "GH",
    markColor: "var(--color-ink)",
    connectSteps: [
      {
        title: "Add a variable and a secret",
        body: "In your repository, open Settings → Secrets and variables → Actions. Add OBSTACK_INGEST_URL as a variable, and OBSTACK_API_KEY as a secret.",
        snippet: `OBSTACK_INGEST_URL=${OTLP_HTTP_PLACEHOLDER}
OBSTACK_API_KEY=${API_KEY_PLACEHOLDER}`,
      },
      {
        title: "Record each deploy",
        body: "Add this step to the job that deploys, after the deploy succeeds. Change checkout to the service name your spans report.",
        snippet: GITHUB_ACTIONS_DEPLOY_STEP,
      },
    ],
  },
  {
    slug: "claude-code",
    name: "Claude Code",
    category: "LLM & AI",
    status: "available",
    guide: "/docs/connectors/claude-code",
    blurb: "Cost, tokens, tool runs and errors from every Claude Code session.",
    mark: "CC",
    markColor: "var(--color-llm)",
    connectSteps: [
      {
        title: "Set the variables",
        body: "In the shell you start claude from. There is nothing to install. Claude Code sends the signed-in user's email with everything, so tell your team first. The full guide says what is sent, and how to set this for a whole company.",
        snippet: `export OBSTACK_API_KEY="${API_KEY_PLACEHOLDER}"
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1   # traces, a beta feature
export OTEL_TRACES_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=otlp
export OTEL_METRICS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta
export OTEL_EXPORTER_OTLP_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $OBSTACK_API_KEY"`,
      },
      {
        title: "Check that it worked",
        body: "Open Traces. Within a few seconds there is a trace named claude_code.interaction.",
        snippet: `claude -p "reply with ok"`,
      },
    ],
  },
  {
    slug: "codex",
    name: "OpenAI Codex",
    category: "LLM & AI",
    status: "available",
    guide: "/docs/connectors/codex",
    blurb: "Every Codex session with its turns, tool calls, tokens and cost, without commands or output.",
    mark: "CX",
    markColor: "var(--color-llm)",
    connectSteps: [
      {
        title: "Set the variables",
        body: "Where the Collector will run: each developer's machine, or one machine in your private network. OTEL_RESOURCE_ATTRIBUTES is optional, for your own labels.",
        snippet: `export OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"
export OBSTACK_COLLECTOR_API_KEY="${API_KEY_PLACEHOLDER}"
export OTEL_RESOURCE_ATTRIBUTES="team.id=platform"`,
      },
      {
        title: "Start the Collector",
        body: "It removes commands, their output and the user's email, and gives each turn a price. It listens on its own machine only.",
        snippet: String.raw`curl -fsSLO ${CONFIG}/codex.yaml

docker run -d --name obstack-codex --restart unless-stopped -m 256m \
  -p 127.0.0.1:4318:4318 \
  -v "$PWD/codex.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -e OBSTACK_INGEST_ENDPOINT -e OBSTACK_COLLECTOR_API_KEY \
  -e OTEL_RESOURCE_ATTRIBUTES \
  otel/opentelemetry-collector-contrib:0.158.0`,
      },
      {
        title: "Point Codex at it",
        body: "Add this to ~/.codex/config.toml. The address is the Collector's, not obstack's.",
        snippet: `[otel]
environment = "production"
log_user_prompt = false
exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/logs", protocol = "binary" } }
trace_exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/traces", protocol = "binary" } }
metrics_exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/metrics", protocol = "binary" } }`,
      },
    ],
  },
  {
    slug: "n8n",
    name: "n8n",
    category: "LLM & AI",
    status: "available",
    guide: "/docs/guides/n8n",
    blurb: "Every workflow run as a trace: each node, the AI Agent's model calls with their cost, and its failed tools.",
    mark: "N8",
    markColor: "var(--color-llm)",
    // The Quickstart's n8n tab has the first two, with the key in them (`onboarding/n8n-tab.ts`).
    connectSteps: [
      {
        title: "Enter your address and key in n8n",
        body: "For an n8n that you host yourself, from version 2.27. Open Settings → OpenTelemetry, turn it on, enter these values and save. Send test trace shows whether they are right. From then on, n8n sends every run of a published workflow, but not those that you start in the editor.",
        snippet: `OTLP endpoint:  ${OTLP_HTTP_PLACEHOLDER}
Header key:     authorization
Header value:   Bearer ${API_KEY_PLACEHOLDER}`,
      },
      {
        title: "Or add three lines to your Compose file",
        body: "From version 2.19. They go under environment of the n8n service. In queue mode, every worker and webhook processor needs them too. Then start n8n again with docker compose up -d. If you set variables somewhere else, use the same names and values, without the dashes.",
        snippet: `      - N8N_OTEL_ENABLED=true
      - N8N_OTEL_EXPORTER_OTLP_ENDPOINT=${OTLP_HTTP_PLACEHOLDER}
      - N8N_OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer ${API_KEY_PLACEHOLDER}`,
      },
      {
        title: "Get told when a step fails",
        body: "In Alerts, add a channel, then a new rule: trace, error_rate_pct, service n8n, 5m, > 0. It also fires when only a tool of an AI Agent failed and n8n calls the run a success.",
      },
    ],
  },

  /* ---------- coming soon ---------- */
  // Each of these is built, tested and has a guide that a reader can follow
  // today, against the hosted ingest or their own. They say "guide" and not "connect"
  // because none has been tried with a live account (D101/D208): the tests use
  // the vendor's documented formats, or its open source parts. A card moves to
  // `available` when somebody has done that and read the stored data back.
  {
    slug: "vercel",
    name: "Vercel",
    category: "PaaS",
    status: "coming-soon",
    guide: "/docs/connectors/vercel-log-drains",
    blurb: "Log drains for functions and edge, correlated with their traces.",
    mark: "VC",
    markColor: "var(--color-ink)",
  },
  {
    slug: "aws-cloudwatch",
    name: "AWS CloudWatch Logs",
    category: "Cloud",
    status: "coming-soon",
    guide: "/docs/connectors/aws-cloudwatch",
    blurb: "Subscription filter → forwarder → obstack. Lambda, ECS, anything that logs.",
    mark: "AW",
    markColor: "var(--color-tool)",
  },
  {
    slug: "gcp-logging",
    name: "Google Cloud Logging",
    category: "Cloud",
    status: "coming-soon",
    guide: "/docs/connectors/gcp-logging",
    blurb: "Cloud Run, Cloud Functions and GKE logs, through a log sink and one small collector.",
    mark: "GC",
    markColor: "var(--color-api)",
  },
  {
    slug: "azure-monitor",
    name: "Azure Monitor",
    category: "Cloud",
    status: "coming-soon",
    guide: "/docs/connectors/azure-monitor",
    blurb: "Azure resource logs and metrics, through an event hub.",
    mark: "AZ",
    markColor: "var(--color-api)",
  },
  {
    slug: "railway",
    name: "Railway",
    category: "PaaS",
    status: "coming-soon",
    guide: "/docs/connectors/railway",
    blurb: "Traces, logs and metrics from your Railway services, tagged with environment, region, deployment and commit.",
    mark: "RW",
    markColor: "var(--color-agent)",
  },
  {
    slug: "flyio",
    name: "Fly.io",
    category: "PaaS",
    status: "coming-soon",
    guide: "/docs/connectors/flyio",
    blurb: "Send every Fly app's logs to obstack with one small Fly app.",
    mark: "FL",
    markColor: "var(--color-agent)",
  },
  {
    slug: "render",
    name: "Render",
    category: "PaaS",
    status: "coming-soon",
    guide: "/docs/connectors/render",
    blurb: "Service metrics from Render's metrics stream, and logs through a small collector.",
    mark: "RD",
    markColor: "var(--color-agent)",
  },
  {
    slug: "heroku",
    name: "Heroku",
    category: "PaaS",
    status: "coming-soon",
    guide: "/docs/connectors/heroku",
    blurb: "Logs, router traces and platform errors from Fir apps, and logs from Cedar apps through a small forwarder.",
    mark: "HK",
    markColor: "var(--color-agent)",
  },
  {
    slug: "supabase",
    name: "Supabase",
    category: "PaaS",
    status: "coming-soon",
    guide: "/docs/connectors/supabase",
    blurb: "Postgres, Auth, API and Edge Function logs through a Supabase log drain.",
    mark: "SB",
    markColor: "var(--color-infra)",
  },
  {
    slug: "cloudflare-workers",
    name: "Cloudflare Workers",
    category: "PaaS",
    status: "coming-soon",
    guide: "/docs/connectors/cloudflare-workers",
    blurb: "Traces and logs from your Workers, with no code change.",
    mark: "CF",
    markColor: "var(--color-tool)",
  },
  {
    slug: "openrouter",
    name: "OpenRouter",
    category: "LLM & AI",
    status: "coming-soon",
    guide: "/docs/gateways/openrouter",
    blurb: "Gateway-side capture of every model call — zero code change.",
    mark: "OR",
    markColor: "var(--color-llm)",
  },
  {
    slug: "vercel-ai-gateway",
    name: "Vercel AI Gateway",
    category: "LLM & AI",
    status: "coming-soon",
    guide: "/docs/gateways/vercel-ai-gateway",
    blurb: "Provider-agnostic LLM call capture through the gateway.",
    mark: "AG",
    markColor: "var(--color-llm)",
  },
];

export const categories: ConnectorCategory[] = [
  "Servers & containers",
  "Cloud",
  "PaaS",
  "LLM & AI",
  "Databases",
  "Queues & Events",
  "CI/CD",
];
