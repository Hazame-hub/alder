//go:build conformance

package conformance

import (
	"encoding/json"
	"net/http"
	"testing"
)

// A session that may not read the configuration tree is told so, in the words
// /config/indexes uses, rather than "No such entry" for a tree that is there.
func TestReplicationWithoutConfigurationAccessSaysSo(t *testing.T) {
	for _, s := range servers {
		t.Run(s.name, func(t *testing.T) {
			client, base := alder(t, restrictedAs(s))
			res := get(t, client, base+"/replication")
			var body struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal([]byte(res.body), &body); err != nil {
				t.Fatalf("decoding: %v\n%s", err, res.body)
			}
			if res.status != http.StatusBadRequest || body.Error != "config_model_unavailable" {
				t.Errorf("status %d %s, want 400 config_model_unavailable", res.status, res.body)
			}
		})
	}
}
