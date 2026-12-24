package mapping_test

import (
	"fmt"
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

const (
	client   = ptrace.SpanKindClient
	producer = ptrace.SpanKindProducer
)

type attrs map[string]any

// peer is the pair a span with these attributes is stored with.
func peer(t *testing.T, kind ptrace.SpanKind, a attrs) string {
	t.Helper()
	td := ptrace.NewTraces()
	span := td.ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans().AppendEmpty()
	span.SetTraceID(pcommon.TraceID{1})
	span.SetSpanID(pcommon.SpanID{1})
	span.SetKind(kind)
	span.SetStartTimestamp(pcommon.NewTimestampFromTime(time.Now()))
	if err := span.Attributes().FromRaw(a); err != nil {
		t.Fatal(err)
	}
	rows, _ := mapping.SpanRows("ws", td, pricing.Default)
	if len(rows) != 1 {
		t.Fatalf("%v: %d rows", a, len(rows))
	}
	if rows[0].PeerSystem == "" && rows[0].PeerName != "" {
		t.Fatalf("%v: the name %q without a system", a, rows[0].PeerName)
	}
	return rows[0].PeerSystem + " " + rows[0].PeerName
}

// Every line is one system on the map, as different clients report it.
func TestCallsToOneSystemHaveOnePeer(t *testing.T) {
	for want, calls := range map[string][]attrs{
		"postgresql shop@db.internal": {
			{"db.system": "postgresql", "db.name": "shop", "net.peer.name": "db.internal", "net.peer.port": 5432},
			{"db.system.name": "postgresql", "db.namespace": "shop|public", "server.address": "DB.internal", "server.port": 6432},
			{"db.system.name": "postgresql", "db.namespace": "shop", "server.address": "db.internal:5432"},
			{"db.system": "postgres", "db.name": "shop", "server.address": "db.internal."},
		},
		"microsoft.sql_server shop@sql.internal": {
			{"db.system": "mssql", "db.name": "shop", "net.peer.name": "sql.internal"},
			{"db.system.name": "microsoft.sql_server", "db.namespace": "MAIN|shop", "server.address": "sql.internal"},
		},
		// An address that says nothing about which server it is.
		"postgresql shop": {
			{"db.system": "postgresql", "db.name": "shop", "net.peer.ip": "10.0.3.17"},
			{"db.system.name": "postgresql", "db.namespace": "shop", "server.address": "localhost"},
			{"db.system.name": "postgresql", "db.namespace": "shop", "server.address": "/var/run/postgresql/.s.PGSQL.5432"},
			{"db.system.name": "postgresql", "db.namespace": "shop"},
		},
		"postgresql ": {
			{"db.system": "postgresql", "db.statement": "SELECT 1"},
			{"db.system.name": "postgresql", "server.address": "fd00::17"},
		},
		"postgresql shop@postgres.default": {
			{"db.system": "postgresql", "db.name": "shop", "net.peer.name": "postgres.default.svc.cluster.local"},
			{"db.system": "postgresql", "db.name": "shop", "net.peer.name": "postgres.default.svc"},
			{"db.system": "postgresql", "db.name": "shop", "net.peer.name": "postgres.default"},
		},
		"mongodb shop@mongo-*.mongo": {
			{"db.system": "mongodb", "db.name": "shop", "net.peer.name": "mongo-0.mongo"},
			{"db.system.name": "mongodb", "db.namespace": "shop", "server.address": "mongo-2.mongo"},
			{"db.system.name": "mongodb", "db.namespace": "shop", "server.address": "mongo-0.mongo:27017,mongo-1.mongo:27017"},
		},
		"redis cache.internal": {
			{"db.system": "redis", "net.peer.name": "cache.internal", "db.redis.database_index": 0},
			{"db.system.name": "redis", "db.namespace": "0", "server.address": "cache.internal"},
		},
		"redis localhost": {{"db.system": "redis", "net.peer.name": "127.0.0.1"}},
		"aws.dynamodb dynamodb.us-east-1.amazonaws.com": {
			{"db.system": "dynamodb", "rpc.system": "aws-api", "rpc.service": "DynamoDB", "server.address": "dynamodb.us-east-1.amazonaws.com"},
			{"db.system.name": "aws.dynamodb", "server.address": "dynamodb.us-east-1.amazonaws.com"},
		},
		"api api.stripe.com": {
			{"http.method": "POST", "http.url": "https://key:secret@api.stripe.com:443/v1/charges"},
			{"http.method": "POST", "http.host": "api.stripe.com:443"},
			{"http.request.method": "POST", "url.full": "https://api.stripe.com/v1/charges"},
			{"http.request.method": "POST", "server.address": "api.stripe.com", "server.port": 443},
		},
		"api payments": {
			{"peer.service": "payments"},
			{"service.peer.name": "payments", "http.request.method": "GET", "server.address": "10.1.2.3"},
			{"rpc.system": "grpc", "rpc.service": "pay.v1.Payments", "server.address": "payments"},
		},
		"api pay.v1.Payments": {{"rpc.system.name": "grpc", "rpc.service": "pay.v1.Payments"}},
		"api S3":              {{"rpc.system": "aws-api", "rpc.service": "S3", "server.address": "shots.s3.us-east-1.amazonaws.com"}},
		"api localhost":       {{"http.request.method": "GET", "server.address": "::1"}},
		"api ":                {{"http.request.method": "GET", "server.address": "203.0.113.7"}},
	} {
		for _, call := range calls {
			if got := peer(t, client, call); got != want {
				t.Errorf("%v\n got %q\nwant %q", call, got, want)
			}
		}
	}
}

func TestQueuesAreNamedByTheirDestination(t *testing.T) {
	for _, c := range []struct {
		want string
		call attrs
	}{
		{"kafka orders", attrs{"messaging.system": "kafka", "messaging.destination": "orders"}},
		{"kafka orders", attrs{"messaging.system": "kafka", "messaging.destination.name": "orders", "server.address": "kafka-1.internal", "messaging.operation.type": "send"}},
		{"aws_sqs orders", attrs{"messaging.system": "AmazonSQS", "rpc.system": "aws-api", "rpc.service": "SQS", "messaging.destination.name": "https://sqs.us-east-1.amazonaws.com/123456789012/orders"}},
		{"aws.sns orders", attrs{"messaging.system": "aws_sns", "messaging.destination.name": "arn:aws:sns:us-east-1:123456789012:orders"}},
		{"rabbitmq /customers/{id}", attrs{"messaging.system": "rabbitmq", "messaging.destination.name": "/customers/ada", "messaging.destination.template": "/customers/{id}"}},
		{"rabbitmq ", attrs{"messaging.system": "rabbitmq", "messaging.destination.name": "reply-ada", "messaging.destination.temporary": true}},
		{"rabbitmq amq.gen-*", attrs{"messaging.system": "rabbitmq", "messaging.destination.name": "amq.gen-JzTY20BRgKOHjmUJj0wLg"}},
	} {
		if got := peer(t, producer, c.call); got != c.want {
			t.Errorf("%v\n got %q\nwant %q", c.call, got, c.want)
		}
	}
}

func TestModelCallsArePeersOfTheirProvider(t *testing.T) {
	for spelling, want := range map[string]string{
		"openai": "openai", "openai.chat": "openai", "openai.embedding": "openai",
		"Anthropic": "anthropic", "anthropic.messages": "anthropic", "anthropic_llm": "anthropic",
		"AWS": "aws.bedrock", "aws.bedrock": "aws.bedrock", "bedrock": "aws.bedrock",
		"azure.ai.openai": "azure", "az.ai.inference": "azure",
		"google.generative-ai": "google", "gcp.gemini": "google", "vertexai": "google",
		"mistral_ai": "mistral", "mistral.chat": "mistral", "x_ai": "xai", "openrouter": "openrouter",
	} {
		call := attrs{"gen_ai.system": spelling, "gen_ai.operation.name": "chat", "server.address": "api.example.com", "http.request.method": "POST"}
		if got := peer(t, ptrace.SpanKindInternal, call); got != "llm "+want {
			t.Errorf("%q = %q, want %q", spelling, got, want)
		}
		// A model server's own span is the model, and calls nobody.
		if got := peer(t, ptrace.SpanKindServer, call); got != " " {
			t.Errorf("served by %q = %q", spelling, got)
		}
	}
}

func TestOtherSpansHaveNoPeer(t *testing.T) {
	database := attrs{"db.system": "postgresql", "db.name": "shop"}
	for _, kind := range []ptrace.SpanKind{ptrace.SpanKindUnspecified, ptrace.SpanKindInternal, ptrace.SpanKindServer, ptrace.SpanKindConsumer} {
		if got := peer(t, kind, database); got != " " {
			t.Errorf("a %v span has the peer %q", kind, got)
		}
	}
	for _, call := range []attrs{
		{"http.request.method": "GET"}, // to nowhere it says
		{"http.request.method": "GET", "url.full": "/relative"},
		{"net.peer.name": "db.internal", "net.transport": "ip_tcp"}, // a socket, under the call that opened it
		{"messaging.system": "kafka", "messaging.destination.name": "orders", "messaging.operation.type": "receive"},
		{"messaging.system": "aws_sqs", "messaging.destination": "orders", "messaging.operation": "process"},
	} {
		if got := peer(t, client, call); got != " " {
			t.Errorf("%v has the peer %q", call, got)
		}
	}
}

// Names that differ by an id only are one box, and names that are words stay.
func TestIDsInNames(t *testing.T) {
	for host, want := range map[string]string{
		"tenant-83721.api.example.com":                     "tenant-*.api.example.com",
		"tenant83721.api.example.com":                      "tenant*.api.example.com",
		"tenant-83721.internal":                            "tenant-*.internal",
		"550e8400-e29b-41d4-a716-446655440000.example.com": "*.example.com",
		"a1b2c3d4e5.execute-api.eu-west-1.amazonaws.com":   "*.execute-api.eu-west-1.amazonaws.com",
		"ip-10-0-3-17.eu-west-1.compute.internal":          "ip-*.eu-west-1.compute.internal",
		"ep-cool-dew-a1b2c3d4.us-east-2.aws.neon.tech":     "ep-cool-dew-*.us-east-2.aws.neon.tech",
		"checkout-7f9c8d6b5.shop":                          "checkout-*.shop",
		"api.1password.com":                                "api.1password.com",
		"1password.com":                                    "1password.com",
		"outlook.office365.com":                            "outlook.office365.com",
		"route53.amazonaws.com":                            "route53.amazonaws.com",
		"s3.us-east-1.amazonaws.com":                       "s3.us-east-1.amazonaws.com",
		"oauth2.googleapis.com":                            "oauth2.googleapis.com",
		"feedback.example.com":                             "feedback.example.com",
		"elasticsearch7":                                   "elasticsearch7",
		"api-v2.example.com":                               "api-v2.example.com",
	} {
		if got := peer(t, client, attrs{"http.request.method": "GET", "server.address": host}); got != "api "+want {
			t.Errorf("%s\n got %q\nwant %q", host, got, "api "+want)
		}
	}
	for database, want := range map[string]string{"tenant_83721": "tenant_*", "shop2": "shop2", "app": "app"} {
		if got := peer(t, client, attrs{"db.system": "mysql", "db.name": database}); got != "mysql "+want {
			t.Errorf("%s = %q, want %q", database, got, want)
		}
	}
	for host, want := range map[string]string{
		"cluster0-shard-00-02.ab1cd.mongodb.net":        "cluster0-shard-*-*.ab1cd.mongodb.net",
		"shop.c9akciq32rm6.eu-west-1.rds.amazonaws.com": "shop.*.eu-west-1.rds.amazonaws.com",
		"redis-0001-001.cache.use1.cache.amazonaws.com": "redis-*-*.cache.use1.cache.amazonaws.com",
		"project_db_1": "project_db_*",
	} {
		if got := peer(t, client, attrs{"db.system": "mongodb", "server.address": host}); got != "mongodb "+want {
			t.Errorf("%s = %q, want %q", host, got, want)
		}
	}
}

func TestAThousandTenantsAreAFewPeers(t *testing.T) {
	seen := map[string]bool{}
	for i := range 1000 {
		id := uint32(i+1) * 2654435761 // spread like a hash
		for _, host := range []string{
			fmt.Sprintf("tenant-%d.example.com", 1000+i),
			fmt.Sprintf("%08x.example.com", id),
			fmt.Sprintf("shop-%08x.internal", id),
			fmt.Sprintf("%08x-0000-4000-8000-%012x.example.com", id, i),
			fmt.Sprintf("10-%d-%d-7.pods.example.com", i/250, i%250),
		} {
			seen[peer(t, client, attrs{"http.request.method": "GET", "server.address": host})] = true
		}
	}
	// A few hashes look like a word with a number after it.
	if len(seen) > 40 {
		t.Errorf("5,000 hosts are %d peers: %v", len(seen), seen)
	}
}
