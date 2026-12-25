// K1: one definition. deploy/helm/obstack/ (T4) cannot reference files
// outside its own chart directory — Helm's `.Files` is chart-rooted — so the
// two D14/D11-binding artifacts it needs are physical copies rather than
// references:
//
//	deploy/compose/clickhouse/users.d/obstack-users.xml -> deploy/helm/obstack/files/obstack-users.xml
//	deploy/collector/config.yaml                        -> deploy/helm/obstack/files/collector-config.yaml
//
// A copy that is allowed to drift is the second, silently-diverging
// definition K1 already refused once (PR #3's layer vocabulary contract,
// alongside this file; S2.1 L2 — a cross-tree literal drifts outside the
// tree being edited). D40 rules the users copy pinned by a byte-equality
// test in this suite rather than regenerated at package time; the same
// reasoning applies to the collector config, which
// deploy/collector/README.md states as a byte-for-byte hand-off in exactly
// these words: "T4 packages this file, byte-for-byte, as the DaemonSet's
// ConfigMap; it is not re-derived there."
//
// Both pairs are read through repoRoot (layer_contract_test.go), the actual
// repo root rather than a relative guess, so the test finds both trees
// regardless of the working directory `go test` was invoked from.
package mapping_test

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// chartCopyPairs is the whole K1 contract this file checks: each source file
// and the chart's copy of it. Adding a third chart-packaged artifact means
// adding a row here, not a new test function.
var chartCopyPairs = []struct {
	name   string
	source string
	copy   string
}{
	{
		name:   "ClickHouse users (D11/D40)",
		source: filepath.Join("deploy", "compose", "clickhouse", "users.d", "obstack-users.xml"),
		copy:   filepath.Join("deploy", "helm", "obstack", "files", "obstack-users.xml"),
	},
	{
		name:   "obstack-collector DaemonSet config (T1/T4 hand-off)",
		source: filepath.Join("deploy", "collector", "config.yaml"),
		copy:   filepath.Join("deploy", "helm", "obstack", "files", "collector-config.yaml"),
	},
}

func TestChartFilesAreByteEqualToTheirSource(t *testing.T) {
	root := repoRoot(t)

	for _, pair := range chartCopyPairs {
		t.Run(pair.name, func(t *testing.T) {
			source, err := os.ReadFile(filepath.Join(root, pair.source))
			if err != nil {
				t.Fatalf("read %s: %v", pair.source, err)
			}
			chartCopy, err := os.ReadFile(filepath.Join(root, pair.copy))
			if err != nil {
				t.Fatalf("read %s: %v", pair.copy, err)
			}

			if string(source) != string(chartCopy) {
				t.Fatalf("%s is not byte-equal to %s — K1 refuses a second, drifting definition; copy %s over %s and re-run",
					pair.copy, pair.source, pair.source, pair.copy)
			}
		})
	}
}

// Every role that this repository asks a cluster for only reads. `nodes/proxy`
// was in the chart until 0.11.0: with the verb `get` it looks like a read, and
// it lets its holder run commands in every pod. So a subresource is refused
// unless it is named here, whatever the verb is.
//
// This reads the template's text, so that it runs without helm. The chart's
// `acceptance.ts render` asks the same of what helm renders.
var (
	roleVerbs        = []string{"get", "list", "watch"}
	roleSubresources = []string{"nodes/stats"}
	// The guide's file still has the upstream receiver's whole list. These four read
	// what the object itself already shows, and run nothing.
	guideSubresources = append([]string{"namespaces/status", "nodes/spec", "pods/status", "replicationcontrollers/status"}, roleSubresources...)
	roleListKey       = regexp.MustCompile(`^(?:- )?(apiGroups|resources|verbs|resourceNames|nonResourceURLs):\s*(.*)$`)
)

// roleProblems gives back what the rules of one manifest allow beyond reading,
// and how many rules it saw.
func roleProblems(manifest string, subresources []string) (problems []string, rules int) {
	for _, doc := range strings.Split(manifest, "\n---") {
		if !regexp.MustCompile(`(?m)^kind: (?:Cluster)?Role$`).MatchString(doc) {
			continue
		}
		_, body, _ := strings.Cut(doc, "\nrules:")
		key := ""
		for _, line := range strings.Split(body, "\n") {
			line, _, _ = strings.Cut(line, "#")
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "{{") {
				continue
			}
			values := strings.TrimPrefix(line, "- ")
			if m := roleListKey.FindStringSubmatch(line); m != nil {
				key, values = m[1], m[2]
				if key == "verbs" {
					rules++
				}
			}
			for _, value := range strings.Split(strings.Trim(values, "[]"), ",") {
				value = strings.Trim(strings.TrimSpace(value), `"'`)
				if value == "" {
					continue
				}
				ok := true
				switch key {
				case "verbs":
					ok = slices.Contains(roleVerbs, value)
				case "resources":
					ok = value != "*" && value != "secrets" && (!strings.Contains(value, "/") || slices.Contains(subresources, value))
				case "apiGroups":
					ok = value != "*"
				case "resourceNames":
				default:
					ok = false
				}
				if !ok {
					problems = append(problems, key+": "+value)
				}
			}
		}
	}
	return problems, rules
}

func TestRolesOnlyRead(t *testing.T) {
	root := repoRoot(t)
	seen := map[string]bool{}
	for dir, subresources := range map[string][]string{
		filepath.Join("deploy", "helm", "obstack", "templates"): roleSubresources,
		filepath.Join("deploy", "collector"):                    guideSubresources,
	} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, entry os.DirEntry, err error) error {
			if err != nil || entry.IsDir() || filepath.Ext(path) != ".yaml" {
				return err
			}
			manifest, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			problems, rules := roleProblems(string(manifest), subresources)
			if rules > 0 {
				seen[filepath.Base(path)] = true
			}
			if len(problems) > 0 {
				t.Errorf("%s asks for more than reading: %s", entry.Name(), strings.Join(problems, ", "))
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"clusterrole.yaml", "kubernetes.yaml"} {
		if !seen[name] {
			t.Errorf("no role was read in %s: did its layout change?", name)
		}
	}
}

func TestRoleProblemsSeesWhatCanRunSomething(t *testing.T) {
	for _, rule := range []string{
		`resources: ["nodes/stats", "nodes/proxy"]` + "\n    verbs: [\"get\"]",
		`resources: ["pods/exec"]` + "\n    verbs: [\"get\"]",
		"resources:\n      - pods\n      - pods/exec\n    verbs: [get]",
		`resources: ["pods"]` + "\n    verbs: [\"get\", \"create\"]",
		"resources: [\"pods\"]\n    verbs:\n      - patch",
		`resources: ["*"]` + "\n    verbs: [\"get\"]",
		`resources: ["secrets"]` + "\n    verbs: [\"list\"]",
	} {
		manifest := "kind: ClusterRole\nmetadata:\n  name: x\nrules:\n  - apiGroups: [\"\"]\n    " + rule + "\n"
		if problems, _ := roleProblems(manifest, guideSubresources); len(problems) != 1 {
			t.Errorf("found %v, not one problem, in:\n%s", problems, manifest)
		}
	}
}
