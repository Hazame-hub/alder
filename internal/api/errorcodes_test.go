package api

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
)

// An error says whose it is: the request's, the directory's, or Alder's.
// "internal" with a status text said none of that, and a directory outage
// answered as a fault in Alder.
func TestErrorCodesSayWhoseFaultItIs(t *testing.T) {
	entry := "/api/v1/entry?dn=uid%3Dalice%2Cou%3Dpeople%2Cdc%3Dalder%2Cdc%3Dtest"
	type want struct {
		status int
		code   string
		detail string
	}
	cases := []struct {
		name  string
		setup func(f *fakeSession)
		send  func(t *testing.T, rig *testRig) response
		want  want
	}{
		{
			name: "a parameter that does not parse names the parameter",
			send: func(t *testing.T, rig *testRig) response {
				return rig.do(t, http.MethodGet, "/api/v1/tree?dn=dc%3Dalder%2Cdc%3Dtest&limit=abc", nil)
			},
			want: want{http.StatusBadRequest, "bad_request", "limit"},
		},
		{
			name: "a path that is not in the API",
			send: func(t *testing.T, rig *testRig) response {
				return rig.do(t, http.MethodGet, "/api/v1/nonexistent", nil)
			},
			want: want{http.StatusNotFound, "not_found", ""},
		},
		{
			name: "a bind DN with no password is the request's fault, not the network's",
			send: func(t *testing.T, rig *testRig) response {
				return rig.do(t, http.MethodPost, "/api/v1/session", strings.NewReader(
					`{"host":"ldap.example.test","port":636,"tls":"ldaps","bindDn":"cn=admin,dc=alder,dc=test"}`))
			},
			want: want{http.StatusBadRequest, "bad_request", "unauthenticated bind"},
		},
		{
			name: "a user name typed where the bind DN goes names the field and the fix",
			send: func(t *testing.T, rig *testRig) response {
				return rig.do(t, http.MethodPost, "/api/v1/session", strings.NewReader(
					`{"host":"ldap.example.test","port":636,"tls":"ldaps","bindDn":"admin","bindPassword":"x"}`))
			},
			want: want{http.StatusBadRequest, "bad_request", "not a user name"},
		},
		{
			name: "a directory that stopped answering",
			setup: func(f *fakeSession) {
				f.readErr = fmt.Errorf("directory: the directory connection was lost and could not be "+
					"reopened: %w", directory.ErrUnreachable)
			},
			send: func(t *testing.T, rig *testRig) response {
				return rig.do(t, http.MethodGet, entry, nil)
			},
			want: want{http.StatusBadGateway, "directory_unreachable", ""},
		},
		{
			name: "replication on a session that cannot read the configuration",
			setup: func(f *fakeSession) {
				f.caps.ConfigContext = "cn=config"
				f.searchErr = &ldapdriver.Error{Code: 32, Message: "No Such Object"}
			},
			send: func(t *testing.T, rig *testRig) response {
				return rig.do(t, http.MethodGet, "/api/v1/replication", nil)
			},
			want: want{http.StatusBadRequest, "config_model_unavailable", ""},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeSession{caps: defaultCaps(), entry: personAt(t, planAlice, []string{"cn", "Alice"})}
			if tc.setup != nil {
				tc.setup(fake)
			}
			rig := newRig(t, Config{}, fake)
			res := tc.send(t, rig)
			if res.Status != tc.want.status {
				t.Fatalf("status = %d, want %d\n%s", res.Status, tc.want.status, res.Body)
			}
			body := decode[Error](t, res)
			if string(body.Error) != tc.want.code {
				t.Errorf("error = %q, want %q (%s)", body.Error, tc.want.code, res.Body)
			}
			if tc.want.detail != "" && (body.Detail == nil || !strings.Contains(*body.Detail, tc.want.detail)) {
				t.Errorf("detail does not mention %q: %s", tc.want.detail, res.Body)
			}
		})
	}
}
