package cli

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// interruptingReader stands in for a person pressing Ctrl+C at the question:
// the first read cancels the command's context, then either blocks, as a
// terminal does after a signal, or hands over what was typed after it.
type interruptingReader struct {
	cancel context.CancelFunc
	after  string
}

func (r *interruptingReader) Read(p []byte) (int, error) {
	r.cancel()
	if r.after == "" {
		select {}
	}
	n := copy(p, r.after)
	r.after = r.after[n:]
	if n == 0 {
		return 0, io.EOF
	}
	return n, nil
}

// Ctrl+C at the confirmation ends the command at once, says nothing was
// written, exits 5, and sends no apply -- also when "y" is typed after it.
func TestInterruptAtTheConfirmationSendsNothing(t *testing.T) {
	for name, after := range map[string]string{"nothing typed after": "", "y typed after": "y\n"} {
		t.Run(name, func(t *testing.T) {
			s := applyStub(t, planJSON(t, counts{modify: 1}, exactModify("b0")))
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan result, 1)
			go func() {
				done <- s.run(t, runOpts{interactive: true, ctx: ctx,
					stdinReader: &interruptingReader{cancel: cancel, after: after}},
					"apply", writeTemp(t, t.TempDir(), "a.ldif", restoreLDIF))
			}()
			var r result
			select {
			case r = <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("the command was still waiting for an answer after Ctrl+C")
			}
			expectCode(t, r, ExitNotConfirmed)
			if !strings.Contains(r.stderr, "interrupted before the apply was sent, so nothing was written") {
				t.Errorf("stderr does not say nothing was written:\n%s", r.stderr)
			}
			if strings.Contains(r.stderr, "may have been written") {
				t.Errorf("stderr suggests a write that cannot have happened:\n%s", r.stderr)
			}
			if n := len(s.called("POST /api/v1/changeset/apply")); n != 0 {
				t.Errorf("sent %d applies after the interrupt", n)
			}
		})
	}
}

// An interrupt once the apply is sent waits for Alder's answer and reports
// it exactly, rather than abandoning the request and guessing.
func TestInterruptDuringTheApplyReportsWhatWasWritten(t *testing.T) {
	s := applyStub(t, planJSON(t, counts{modify: 1}, exactModify("b0")))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s.on("POST /api/v1/changeset/apply", func(w http.ResponseWriter, _ *http.Request) {
		cancel()
		time.Sleep(200 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"appliedCount":1,"outcomes":[{"index":0,"dn":"`+aliceDN+`","applied":true,"summary":"modified"}]}`)
	})
	r := s.run(t, runOpts{ctx: ctx}, "apply", "--yes", writeTemp(t, t.TempDir(), "a.ldif", restoreLDIF))
	expectCode(t, r, ExitOK)
	if !strings.Contains(r.stderr, "waiting for Alder's answer") {
		t.Errorf("stderr does not say the command is waiting for the answer:\n%s", r.stderr)
	}
	if strings.Contains(r.stderr, "may have been written") {
		t.Errorf("the outcome was reported as unknown though the answer came:\n%s", r.stderr)
	}
}
