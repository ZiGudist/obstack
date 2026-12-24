package receive_test

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"
)

// What AI gateways really put on the wire when they connect: OpenRouter sends
// JSON and will not save a destination until a test request succeeds, Vercel
// sends either encoding and tests the endpoint first too, LiteLLM is an
// OpenTelemetry SDK. The bodies are the ones the mapping tests read.
func TestGatewayRequests(t *testing.T) {
	export := func(name string) []byte {
		body, err := os.ReadFile(filepath.Join("..", "mapping", "testdata", "gateways", name+".json"))
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	inProto := func(body []byte) []byte {
		req := ptraceotlp.NewExportRequest()
		if err := req.UnmarshalJSON(body); err != nil {
			t.Fatal(err)
		}
		return mustMarshal(t, req.MarshalProto)
	}
	openRouter, vercel := export("openrouter.from-docs"), export("vercel-ai-gateway.from-docs")
	connectionTest := []byte(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"openrouter"}}]},` +
		`"scopeSpans":[{"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"openrouter-connection-test",` +
		`"startTimeUnixNano":"1767225600000000000","endTimeUnixNano":"1767225600000000000"}]}]}]}`)

	const bearer = "Bearer " + testKey
	for _, tc := range []struct {
		name string
		req  httpRequest
		want int
	}{
		{"openrouter", httpRequest{contentType: contentTypeJSON, body: openRouter, bearer: bearer}, http.StatusOK},
		{"openrouter gzipped", httpRequest{contentType: contentTypeJSON, body: openRouter, bearer: bearer, gzipped: true}, http.StatusOK},
		{"openrouter's connection test", httpRequest{contentType: contentTypeJSON, body: connectionTest, bearer: bearer}, http.StatusOK},
		{"an empty export", httpRequest{contentType: contentTypeJSON, body: []byte(`{"resourceSpans":[]}`), bearer: bearer,
			headers: map[string]string{"X-Test-Connection": "true"}}, http.StatusOK},
		{"an empty object", httpRequest{contentType: contentTypeJSON, body: []byte(`{}`), bearer: bearer}, http.StatusOK},
		{"no body in protobuf", httpRequest{contentType: contentTypeProto, bearer: bearer}, http.StatusOK},
		{"vercel in protobuf", httpRequest{contentType: contentTypeProto, body: inProto(vercel), bearer: bearer}, http.StatusOK},
		{"vercel in protobuf, gzipped", httpRequest{contentType: contentTypeProto, body: inProto(vercel), bearer: bearer, gzipped: true}, http.StatusOK},
		{"vercel in JSON", httpRequest{contentType: contentTypeJSON, body: vercel, bearer: bearer}, http.StatusOK},
		// Vercel's documentation shows JSON spans with "kind": "server", which is
		// not OTLP. This is why its guide says to pick Protobuf.
		{"a span kind that is a word", httpRequest{contentType: contentTypeJSON,
			body: []byte(strings.Replace(string(vercel), `"kind": 2`, `"kind": "server"`, 1)), bearer: bearer}, http.StatusBadRequest},

		{"a lower-case scheme", httpRequest{contentType: contentTypeJSON, body: openRouter, bearer: "bearer " + testKey}, http.StatusOK},
		// The %20 that OTEL_EXPORTER_OTLP_HEADERS needs. A settings screen, and
		// LiteLLM, send it as it was typed.
		{"an encoded space", httpRequest{contentType: contentTypeJSON, body: openRouter, bearer: "Bearer%20" + testKey}, http.StatusUnauthorized},
		{"a key without the scheme", httpRequest{contentType: contentTypeJSON, body: openRouter, bearer: testKey}, http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := startServer(t)
			tc.req.path = "/v1/traces"
			if resp := post(t, srv, tc.req); resp.StatusCode != tc.want {
				t.Errorf("status = %d, want %d", resp.StatusCode, tc.want)
			}
		})
	}
}
