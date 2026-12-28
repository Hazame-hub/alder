package cli

import (
	"net"
	"strings"
	"testing"
)

// N-11: a refused connection asks whether alder serve is running, rather than
// printing the dial error alone.
func TestARefusedConnectionAsksWhetherAlderServeIsRunning(t *testing.T) {
	l, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	_ = l.Close()
	r := newStub(t).run(t, runOpts{noConnection: true}, "get", "dc=example,dc=test",
		"--api-url", "http://"+addr, "--host", "ldap.example.test", "--bind-dn", "cn=admin,dc=example,dc=test")
	expectCode(t, r, ExitFailed)
	if !strings.Contains(r.stderr, "nothing is listening at http://"+addr) || !strings.Contains(r.stderr, "Is alder serve running there?") {
		t.Errorf("stderr: %s", r.stderr)
	}
}
