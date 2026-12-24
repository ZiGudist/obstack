// Package licences holds the copies of the repository's LICENSE and
// LICENSING.md that the ingest image ships.
package licences

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestCopiesMatchTheRepositoryRoot(t *testing.T) {
	for _, name := range []string{"LICENSE", "LICENSING.md"} {
		want, err := os.ReadFile(filepath.Join("..", "..", "..", name))
		if err != nil {
			t.Fatalf("this test needs the whole repository, not just services/ingest: %v", err)
		}
		got, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s changed at the repository root; from there, run: cp %s services/ingest/licences/", name, name)
		}
	}
}
