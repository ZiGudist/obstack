package mapping

import (
	"net/netip"
	"net/url"
	"regexp"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/ptrace"
)

// This file decides what a span calls outside its own service: the columns
// peer_system and peer_name, which become one box on the service map per pair. The
// caller's span is all there is, because a database sends no spans of its own.
//
// # Which spans
//
// A span of kind client or producer that says one of these, asked in this order:
//
//	db.system.name, db.system            a database or a cache
//	messaging.system                     a queue or a topic
//	an http.* or rpc.* attribute with
//	an address, or a peer's name         an outside API: peer_system is "api"
//
// and a model call (layer llm) of any kind but server and consumer: peer_system is
// "llm". A DynamoDB call says rpc.system too, and an SQS call as well, so the order
// matters. Receiving from a queue is left out: Postgres does not keep the span's kind,
// so the map could not tell who hands the work to whom.
//
// # When two calls go to the same one
//
// When peer_system and peer_name are both equal. The name is:
//
//	database  database@host. db.namespace is unique within its server only, so two
//	          servers with a database "app" each are two. A host that is an IP address
//	          or this machine tells nobody which server it is, and is left out
//	queue     the destination: its template if there is one, else its name
//	API       the peer's name (service.peer.name, peer.service), else the host. An
//	          AWS call without either has its service, such as S3
//	model     the provider
//
// The old and the new semantic conventions give the same pair. Ports are not looked
// at. A span that leaves one of the two parts out names something else than one that
// has both: nothing is guessed, and a call that names nothing has peer_name "".
//
// # Ids
//
// An id inside a name becomes "*", or a host per tenant would be a box per tenant:
// UUIDs, numbers of three digits and more, and mixtures of letters and digits of
// eight characters and more. The numbers that count a cluster's members (mongo-0,
// shard-00-02) go too. Names of words (acme.example.com) cannot be told from real
// ones; what bounds those is the number of boxes the map draws.
//
// # Nothing twice
//
// A call can have two spans: a model call and the HTTP request inside it, an ORM's
// and its driver's. Both have a peer here. The map counts the outer one: a span whose
// parent is a call of the same service is part of that call. It also leaves out an
// API that turns out to be one of the workspace's own services. Both need other spans
// than this one, so the map's query does them (apps/web, server/queries/topology.ts).
const (
	PeerAPI   = "api"
	PeerModel = "llm"
)

// maxPeerName is longer than any host name or topic worth reading.
const maxPeerName = 160

func peerOf(layer, provider string, span ptrace.Span) (system, name string) {
	attrs, kind := span.Attributes(), span.Kind()
	if layer == LayerLLM && kind != ptrace.SpanKindServer && kind != ptrace.SpanKindConsumer {
		return PeerModel, clip(providerName(provider))
	}
	if kind != ptrace.SpanKindClient && kind != ptrace.SpanKindProducer {
		return "", ""
	}

	if system, _ := firstStr(attrs, "db.system.name", "db.system"); system != "" {
		system = systemName(system)
		return system, clip(databaseName(system, attrs))
	}
	if system := attrStr(attrs, "messaging.system"); system != "" {
		if receives(attrs) {
			return "", ""
		}
		return systemName(system), clip(destination(attrs))
	}

	if name, _ := firstStr(attrs, "service.peer.name", "peer.service"); name != "" {
		return PeerAPI, clip(withoutIDs(name))
	}
	rpc, _ := firstStr(attrs, "rpc.system.name", "rpc.system")
	service := attrStr(attrs, "rpc.service")
	if rpc == "aws-api" && service != "" {
		return PeerAPI, clip(service)
	}
	_, http, _ := firstAttr(attrs, attrHTTPMethod, "http.method", "url.full", "http.url")
	if rpc == "" && http == "" {
		return "", ""
	}
	host := address(attrs)
	switch {
	case host == "" && service != "":
		return PeerAPI, clip(service)
	case host == "":
		return "", ""
	case isIP(host) && !isThisMachine(host):
		return PeerAPI, ""
	case isThisMachine(host):
		return PeerAPI, "localhost"
	}
	return PeerAPI, clip(hostName(host))
}

// systemName is a system's name in the current conventions.
func systemName(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if now, ok := renamedSystems[s]; ok {
		return now
	}
	return clip(s)
}

// What db.system and messaging.system called what has another name today, and two
// short names that people write by hand.
var renamedSystems = map[string]string{
	"adabas":             "softwareag.adabas",
	"cosmosdb":           "azure.cosmosdb",
	"db2":                "ibm.db2",
	"dynamodb":           "aws.dynamodb",
	"firebird":           "firebirdsql",
	"h2":                 "h2database",
	"hanadb":             "sap.hana",
	"informix":           "ibm.informix",
	"ingres":             "actian.ingres",
	"intersystems_cache": "intersystems.cache",
	"maxdb":              "sap.maxdb",
	"mongo":              "mongodb",
	"mssql":              "microsoft.sql_server",
	"netezza":            "ibm.netezza",
	"oracle":             "oracle.db",
	"postgres":           "postgresql",
	"redshift":           "aws.redshift",
	"spanner":            "gcp.spanner",

	"amazonsqs": "aws_sqs",
	"aws.sqs":   "aws_sqs",
	"aws_sns":   "aws.sns",
}

// databaseName is database@host, or the part of it that the span has.
func databaseName(system string, attrs pcommon.Map) string {
	database, _ := firstStr(attrs, "db.namespace", "db.name")
	switch system {
	case "postgresql": // shop|public: the old name never had the schema
		database, _, _ = strings.Cut(database, "|")
	case "microsoft.sql_server": // instance|shop, and it never had the instance
		database = database[strings.LastIndexByte(database, '|')+1:]
	case "redis": // only numbers its databases, and most clients say nothing for 0
		database = ""
	}
	database = withoutIDs(database)

	host := address(attrs)
	switch {
	case host == "" || isIP(host) && !isThisMachine(host):
		return database
	case isThisMachine(host):
		if database != "" {
			return database
		}
		return "localhost"
	}
	// The members of a cluster differ by a number in their first label.
	first, rest, dotted := strings.Cut(hostName(host), ".")
	host = word.ReplaceAllStringFunc(first, func(w string) string {
		if strings.Trim(w, digits) == "" {
			return "*"
		}
		return w
	})
	if dotted {
		host += "." + rest
	}
	if database == "" {
		return host
	}
	return database + "@" + host
}

func destination(attrs pcommon.Map) string {
	for _, passing := range []string{"messaging.destination.temporary", "messaging.destination.anonymous"} {
		if attrIs(attrs, passing, "true") {
			return ""
		}
	}
	name, _ := firstStr(attrs, "messaging.destination.template", "messaging.destination.name", "messaging.destination")
	// AWS names a topic by its ARN, and some clients name a queue by its URL.
	if strings.HasPrefix(name, "arn:") {
		name = name[strings.LastIndexByte(name, ':')+1:]
	} else if strings.HasPrefix(name, "http") {
		name = name[strings.LastIndexByte(name, '/')+1:]
	}
	return withoutIDs(name)
}

func receives(attrs pcommon.Map) bool {
	operation, _ := firstStr(attrs, "messaging.operation.type", "messaging.operation")
	switch strings.ToLower(operation) {
	case "receive", "process", "deliver", "settle":
		return true
	}
	return false
}

// providerName is one name for a provider that every convention spells its own way:
// openai.chat, Anthropic, anthropic_llm, az.ai.openai, AWS.
func providerName(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	switch {
	case s == "aws" || strings.Contains(s, "bedrock"):
		return "aws.bedrock"
	case strings.HasPrefix(s, "azure") || strings.HasPrefix(s, "az."):
		return "azure"
	case strings.Contains(s, "google") || strings.Contains(s, "gemini") || strings.Contains(s, "vertex") || strings.HasPrefix(s, "gcp"):
		return "google"
	case strings.HasPrefix(s, "mistral"):
		return "mistral"
	case s == "x_ai":
		return "xai"
	}
	s, _, _ = strings.Cut(s, ".")
	return strings.TrimSuffix(s, "_llm")
}

// address is the host a span says it calls, in lower case and without its port.
func address(attrs pcommon.Map) string {
	host, _ := firstStr(attrs, "server.address", "net.peer.name", "net.peer.ip", "http.host")
	if host == "" {
		if full, _ := firstStr(attrs, "url.full", "http.url"); full != "" {
			// Only the host: what stands before it can be a password.
			if u, err := url.Parse(full); err == nil {
				host = u.Host
			}
		}
	}
	host, _, _ = strings.Cut(host, ",") // a client that was given several
	host = strings.ToLower(strings.TrimSpace(host))
	if strings.HasPrefix(host, "/") {
		return "localhost" // a Unix socket
	}
	if i := strings.LastIndexByte(host, ':'); i >= 0 && (strings.Count(host, ":") == 1 || strings.HasPrefix(host, "[") && host[i-1] == ']') {
		host = host[:i]
	}
	return strings.TrimSuffix(strings.Trim(host, "[]"), ".")
}

func isIP(host string) bool {
	_, err := netip.ParseAddr(host)
	return err == nil
}

func isThisMachine(host string) bool {
	ip, err := netip.ParseAddr(host)
	return host == "localhost" || err == nil && ip.IsLoopback()
}

// hostName leaves out the ids, and what every name inside a Kubernetes cluster ends in.
func hostName(host string) string {
	host = strings.TrimSuffix(strings.TrimSuffix(host, ".cluster.local"), ".svc")
	labels := strings.Split(host, ".")
	for i, label := range labels {
		// The name somebody registered is no id, whatever it looks like: 1password.com.
		if i == len(labels)-2 && !strings.Contains(label, "-") {
			continue
		}
		labels[i] = withoutIDs(label)
	}
	return strings.Join(labels, ".")
}

var (
	uuid     = regexp.MustCompile(`(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)
	dashedIP = regexp.MustCompile(`\b\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}\b`)
	word     = regexp.MustCompile(`[\pL\pN]+`)
	number   = regexp.MustCompile(`^\d{3,}$`)
	numbered = regexp.MustCompile(`^(\pL+)\d{4,}$`)
	hex      = regexp.MustCompile(`(?i)^[0-9a-f]{8,}$`)
	mixed    = regexp.MustCompile(`\d\pL`)
)

const digits = "0123456789"

func withoutIDs(s string) string {
	if !strings.ContainsAny(s, digits) {
		return s
	}
	s = uuid.ReplaceAllString(s, "*")
	s = dashedIP.ReplaceAllString(s, "*")
	return word.ReplaceAllStringFunc(s, func(w string) string {
		switch {
		case !strings.ContainsAny(w, digits):
			return w
		case number.MatchString(w), hex.MatchString(w), len(w) >= 8 && mixed.MatchString(w):
			return "*"
		}
		return numbered.ReplaceAllString(w, "$1*")
	})
}

func clip(s string) string { return clipTo(s, maxPeerName) }

// clipTo trims s and cuts it after max characters, never inside one.
func clipTo(s string, max int) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > max {
		return strings.TrimSpace(string(r[:max]))
	}
	return s
}
