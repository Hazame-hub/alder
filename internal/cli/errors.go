package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"time"

	"github.com/hazame-hub/alder/internal/apiclient"
)

// refusal turns a response Alder did not answer with success into an ExitError.
//
// Alder's typed error is kept whole: its code is what a script switches on, and
// flattening it into "HTTP 409" would throw away the difference between a stale
// plan and a directory refusing a write. The two cases where the reviewed plan
// no longer holds -- the directory moved, or the operation sent is not the one
// planned -- get their own exit code, because the right response to both is to
// plan again and review, never to retry.
func (r *remote) refusal(ctx context.Context, what string, res *http.Response, body []byte) *ExitError {
	var apiErr apiclient.Error
	if isJSON(res.Header) && json.Unmarshal(body, &apiErr) == nil && apiErr.Error != "" {
		e := &ExitError{Code: ExitFailed, Server: compactJSON(body), Message: describeAPIError(what, apiErr)}
		switch {
		case planNoLongerHolds(apiErr):
			e.Code = ExitStale
		case malformedInput(apiErr):
			e.Code = ExitUsage
		}
		return e
	}
	switch res.StatusCode {
	case http.StatusNotFound, http.StatusMethodNotAllowed:
		return r.unsupported(ctx, what)
	case http.StatusRequestEntityTooLarge:
		return failf("request_too_large",
			"Alder refused %s as too large: it reads at most %d MB in one request", what, maxRequestBytes>>20)
	case http.StatusServiceUnavailable:
		return failf("busy", "Alder is answering as many requests as it allows at once; %s was not attempted. Try again", what)
	}
	return failf("unexpected_response", "Alder answered %s with HTTP %d and no error description", what, res.StatusCode)
}

// malformedInput is a refusal of what the command was given -- a DN, a
// filter, an LDIF, snapshot, package or recovery document that does not
// parse -- rather than of what the directory holds. It exits 7, as a wrong
// command line does: the fix is in what was typed or named, and running the
// command again unchanged gives the same answer. Nothing was written.
//
// A document that parses but fails its checksum, or comes from a newer
// format, is not here: the file is well formed, and something else is wrong.
func malformedInput(e apiclient.Error) bool {
	switch e.Error {
	case apiclient.ErrorErrorBadRequest, apiclient.ErrorErrorLdifModeMismatch,
		apiclient.ErrorErrorSnapshotInvalid, apiclient.ErrorErrorPackageInvalid,
		apiclient.ErrorErrorRecoveryInvalid:
		return true
	}
	return false
}

func planNoLongerHolds(e apiclient.Error) bool {
	if e.Error == apiclient.ErrorErrorPlanMismatch {
		return true
	}
	return e.Error == apiclient.ErrorErrorConflict && e.Cause != nil && *e.Cause == apiclient.ErrorCausePlanStale
}

// cliHint says a server's next step in the client's words. The server's hints
// are written for the connection screen; where one names a control there,
// the flag that does the same is named instead.
func cliHint(hint string) string {
	if strings.Contains(hint, "under Certificate options") {
		return "Give the CA certificate that issued it with --ca-file, or with --server-name " +
			"a server name the certificate covers."
	}
	return hint
}

func describeAPIError(what string, e apiclient.Error) string {
	var b strings.Builder
	switch {
	case e.Error == apiclient.ErrorErrorConflict && e.Cause != nil && *e.Cause == apiclient.ErrorCausePlanStale:
		b.WriteString("the plan is stale: the directory changed after it was made, so nothing was written.\n" +
			"Run the command again to review a new plan.")
	case e.Error == apiclient.ErrorErrorPlanMismatch:
		b.WriteString("the changes sent are not the operations that were planned, so nothing was written.\n" +
			"Run the command again to review a new plan.")
	default:
		writef(&b, "%s was refused [%s]: %s", what, e.Error, safe(e.Message))
	}
	if e.Detail != nil && *e.Detail != "" {
		writef(&b, "\n  %s", safe(*e.Detail))
	}
	if e.Hint != nil && *e.Hint != "" {
		writef(&b, "\n  %s", safe(cliHint(*e.Hint)))
	}
	if e.Affected != nil {
		for i, a := range *e.Affected {
			if i == 10 {
				writef(&b, "\n  ... and %d more", len(*e.Affected)-i)
				break
			}
			writef(&b, "\n  change %d: %s", a.Index+1, safe(a.Dn))
		}
	}
	return b.String()
}

// transportFailure is a request that got no answer at all.
func transportFailure(ctx context.Context, what string, err error) *ExitError {
	switch {
	case errors.Is(ctx.Err(), context.Canceled):
		return failf("interrupted", "interrupted while %s", what)
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return failf("timeout", "gave up while %s: --timeout elapsed", what)
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		// Nothing listens there: the commonest cause is that no alder serve
		// was started, which the dial error does not say.
		var urlErr *url.Error
		where := ""
		if errors.As(err, &urlErr) {
			if u, parseErr := url.Parse(urlErr.URL); parseErr == nil {
				where = " at " + u.Scheme + "://" + u.Host
			}
		}
		return failf("unreachable", "could not reach Alder while %s: nothing is listening%s.\n"+
			"  Is alder serve running there? The client works through one: start it, or point --api-url (ALDER_API_URL) at it.",
			what, where)
	}
	return failf("unreachable", "could not reach Alder while %s: %v", what, err)
}

// unsupported explains a server that does not have an endpoint this client
// needs, which in practice is an older Alder.
func (r *remote) unsupported(ctx context.Context, what string) *ExitError {
	version := "a version that did not say"
	probe, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if res, err := r.api.GetSourceOfferWithResponse(probe); err == nil && res.JSON200 != nil {
		version = "version " + safe(res.JSON200.Version)
	}
	return failf("unsupported_server",
		"the Alder server at %s (%s) has no endpoint for %s. This client is alder %s; "+
			"\"Which servers the client works with\" in docs/CLI.md names the server each command needs, "+
			"and 1.14 or later has them all",
		r.base, version, what, r.env.Version)
}

func isJSON(h http.Header) bool {
	mt, _, err := mime.ParseMediaType(h.Get("Content-Type"))
	return err == nil && (mt == "application/json" || strings.HasSuffix(mt, "+json"))
}

func compactJSON(doc []byte) json.RawMessage {
	var buf bytes.Buffer
	if err := json.Compact(&buf, doc); err != nil {
		return json.RawMessage(bytes.Clone(doc))
	}
	return json.RawMessage(buf.Bytes())
}
