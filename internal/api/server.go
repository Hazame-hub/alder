package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/gofiber/fiber/v2"

	"github.com/hazame-hub/alder/internal/allowlist"
	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/entrytemplate"
	"github.com/hazame-hub/alder/internal/ldif"
	"github.com/hazame-hub/alder/internal/plan"
	"github.com/hazame-hub/alder/internal/session"
	"github.com/hazame-hub/alder/internal/signing"
)

// Config is what the server needs from the command line.
type Config struct {
	// Secure marks the deployment as HTTPS, which decides the cookie name and
	// whether the Secure attribute is set. It is true unless the operator asked
	// for plain HTTP.
	Secure bool
	// AllowPlaintextLDAP permits connecting to a directory without TLS.
	AllowPlaintextLDAP bool
	// ReadOnly refuses every write at the API layer, whatever the directory
	// would have allowed. It is a seatbelt for demos and for a bind that has
	// more rights than the session needs.
	ReadOnly bool

	IdleTimeout time.Duration
	MaxLifetime time.Duration

	// MaxInFlight bounds how many API requests are answered at once. Zero uses
	// DefaultMaxInFlight; a negative number turns the bound off, which is for
	// somebody who has measured their own directory and decided.
	MaxInFlight int

	// MaxSessions bounds how many directory sessions are open at once. Zero
	// uses DefaultMaxSessions; a negative number turns the bound off.
	MaxSessions int

	// AllowedTargets restricts which directories a caller may ask Alder to
	// connect to. Nil or empty permits any, which is the default: Alder is
	// normally run beside the directory by the person who owns both, and a
	// mandatory allowlist would be a configuration step before the first useful
	// screen. See internal/allowlist for what it does and does not defend.
	AllowedTargets *allowlist.List

	// SourceURL is where this build's source can be obtained, served at
	// /api/v1/source to satisfy AGPL-3.0 section 13. An operator running a
	// modified Alder is required to point it at their own source.
	SourceURL string
	// Version is reported alongside the source offer, so someone can tell which
	// build they are being offered the source of.
	Version string

	// TrustedKeys are the public keys this server accepts signatures from.
	// Public keys only: there is no field here for a private one, because the
	// server never signs. Empty means every signature is reported as
	// untrusted, which is what an operator who named no key asked for.
	TrustedKeys signing.TrustedKeys
	// RequireSignature refuses a document that is not signed by a trusted key.
	// Off by default: signing is something a deployment adopts, not something
	// Alder imposes on every file written before it existed.
	RequireSignature bool

	// Templates are the entry templates offered for creating users and
	// groups: the built-ins and any from --templates. Nil means the built-ins.
	Templates *entrytemplate.Set
}

// Server implements the generated ServerInterface.
type Server struct {
	driver   directory.Driver
	sessions *session.Store
	logger   *slog.Logger
	cfg      Config
	gate     *gate
	// planner holds the fingerprint key that makes a plan's baseline mean
	// something, so it lives as long as the process and no longer.
	planner *plan.Planner
	// continuations are the paging tokens already answered (treepaging.go).
	continuations *continuationLedger
}

// NewServer returns a Server. The caller owns the session store's lifetime and
// should call Close on shutdown.
func NewServer(logger *slog.Logger, cfg Config) *Server {
	if logger == nil {
		logger = slog.Default()
	}
	sessions := session.NewStore(logger, cfg.IdleTimeout, cfg.MaxLifetime)
	switch {
	case cfg.MaxSessions == 0:
		sessions.SetLimit(DefaultMaxSessions)
	case cfg.MaxSessions > 0:
		sessions.SetLimit(cfg.MaxSessions)
	}
	return &Server{
		planner:  newPlanner(logger),
		driver:   ldapdriver.New(logger, cfg.AllowPlaintextLDAP),
		sessions: sessions,
		logger:   logger,
		cfg:      cfg,
		gate:     gateFor(cfg),

		continuations: newContinuationLedger(),
	}
}

// newPlanner builds the planner, or dies trying.
//
// The only way this fails is crypto/rand refusing to produce a key, which is
// not a condition to carry on from: without one, every baseline would be the
// same value and a stale plan would verify. Better to refuse to start.
func newPlanner(logger *slog.Logger) *plan.Planner {
	p, err := plan.NewPlanner(isNoSuchObject)
	if err != nil {
		logger.Error("cannot generate a plan fingerprint key", "error", err)
		panic("alder: " + err.Error())
	}
	return p
}

// Close releases every directory connection.
func (s *Server) Close() { s.sessions.Close() }

// Register mounts the API on a Fiber router under /api/v1.
func (s *Server) Register(app *fiber.App) {
	// Mounted here rather than through FiberServerOptions.Middlewares, which the
	// generator turns into a bare router.Use and so applies to the whole app,
	// the SPA's own assets included. Those are served from memory, and queueing
	// them behind directory work would make a busy Alder look broken rather
	// than busy.
	// Before the gate: a request refused for where it came from should not
	// wait for a slot to be told so.
	app.Use("/api/v1", sameOriginWrites)
	app.Use("/api/v1", s.gate.limit())
	RegisterHandlersWithOptions(app, s, FiberServerOptions{BaseURL: "/api/v1"})
}

// cookieName is the session cookie for this deployment.
func (s *Server) cookieName() string {
	if s.cfg.Secure {
		return session.CookieName
	}
	return session.CookieNameInsecure
}

// setSessionCookie issues the session cookie.
//
// httpOnly keeps it away from any script on the page, Secure keeps it off
// plaintext connections, and SameSite=Strict means a request originating from
// another site never carries it. It is Strict rather than Lax because there is
// no CSRF token in the design. Another origin on the same site still gets the
// cookie, and sameOriginWrites is what refuses its writes.
func (s *Server) setSessionCookie(c *fiber.Ctx, id string) {
	c.Cookie(&fiber.Cookie{
		Name:     s.cookieName(),
		Value:    id,
		Path:     "/",
		HTTPOnly: true,
		Secure:   s.cfg.Secure,
		SameSite: fiber.CookieSameSiteStrictMode,
	})
}

func (s *Server) clearSessionCookie(c *fiber.Ctx) {
	c.Cookie(&fiber.Cookie{
		Name:     s.cookieName(),
		Value:    "",
		Path:     "/",
		HTTPOnly: true,
		Secure:   s.cfg.Secure,
		SameSite: fiber.CookieSameSiteStrictMode,
		Expires:  time.Unix(0, 0),
		MaxAge:   -1,
	})
}

// current resolves the session from the request cookie.
func (s *Server) current(c *fiber.Ctx) (*session.Session, error) {
	return s.sessions.Get(c.Cookies(s.cookieName()))
}

// require resolves the session or writes a 401 and returns nil.
func (s *Server) require(c *fiber.Ctx) *session.Session {
	sess, err := s.current(c)
	if err != nil {
		_ = writeError(c, fiber.StatusUnauthorized, ErrorErrorUnauthorized,
			"Not connected to a directory. Connect first.", "")
		return nil
	}
	return sess
}

// requireWritable resolves the session and refuses writes in read-only mode.
func (s *Server) requireWritable(c *fiber.Ctx) *session.Session {
	sess := s.require(c)
	if sess == nil {
		return nil
	}
	if sess.ReadOnly {
		_ = writeError(c, fiber.StatusForbidden, ErrorErrorForbidden,
			"This Alder instance is running read-only, so it will not write to the directory.", "")
		return nil
	}
	return sess
}

// --- error mapping ----------------------------------------------------------

// writeError renders an Error body with the given status.
func writeError(c *fiber.Ctx, status int, code ErrorError, message, detail string) error {
	body := Error{Error: code, Message: message}
	if detail != "" {
		body.Detail = &detail
	}
	return c.Status(status).JSON(body)
}

// fail turns a domain error into the right status and body.
//
// The mapping matters for the UI more than it looks: "you are not allowed to do
// that", "that entry does not exist" and "the server rejected this value" are
// three different things a user can act on, and collapsing them into 500 turns
// every one of them into a support ticket.
func (s *Server) fail(c *fiber.Ctx, err error) error {
	// First, because it wraps the LDAP error underneath it. Matching the
	// inner one would report "the directory did not answer", which is the
	// one thing this case is not: the directory may have answered the
	// server perfectly well and only the answer was lost.
	//
	// 409 rather than 502, deliberately. A 502 is what proxies, clients and
	// retry middleware are built to try again, and an automatically repeated
	// ambiguous write is the exact accident the driver refuses to cause.
	// Nothing retries a 409 by reflex.
	if errors.Is(err, directory.ErrWriteOutcomeUnknown) {
		return writeError(c, fiber.StatusConflict, ErrorErrorWriteOutcomeUnknown,
			"The connection was lost while this change was being sent, so whether the directory "+
				"applied it is unknown. Alder will not send it again by itself.",
			err.Error())
	}

	// Before the LDAP error, which a lost connection may also carry: the
	// directory stopped answering, and that is neither Alder failing (500)
	// nor the directory refusing something (an LDAP code). 502, which the
	// header's health indicator reads as the directory being away.
	if errors.Is(err, directory.ErrUnreachable) {
		s.logger.WarnContext(c.UserContext(), "the directory is not answering", "path", c.Path(), "error", err)
		return writeError(c, fiber.StatusBadGateway, ErrorErrorDirectoryUnreachable,
			"The directory is not answering. Alder is running and the session is kept: try again "+
				"once the directory is back, or reconnect.",
			"The connection to the directory was lost and could not be opened again. The reason is in "+
				"this Alder's log.")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return writeError(c, fiber.StatusGatewayTimeout, ErrorErrorDirectoryUnreachable,
			"The directory did not answer in time. Alder is running: try again, or narrow what was asked.",
			"")
	}

	// Before the LDAP error it may wrap: the tree and /search carry on past
	// it, so this reaches a caller only where nothing could, and "Protocol
	// Error" says nothing anybody can act on.
	if errors.Is(err, directory.ErrPagingCookieOutlived) {
		return writeError(c, fiber.StatusConflict, ErrorErrorConflict,
			"The paging cookie no longer continues its search: it was issued on another connection, "+
				"or another paged search replaced it. Start again from the first page.",
			"")
	}

	var ldapErr *ldapdriver.Error
	if errors.As(err, &ldapErr) {
		switch {
		case ldapErr.IsNoSuchObject():
			return writeErrorWithLDAP(c, fiber.StatusNotFound, ErrorErrorNotFound,
				"No such entry.", ldapErr.Error(), ldapErr)
		case ldapErr.IsInsufficientAccess():
			return writeErrorWithLDAP(c, fiber.StatusForbidden, ErrorErrorForbidden,
				"The directory refused this operation for the account you are bound as.",
				ldapErr.Error(), ldapErr)
		case ldapErr.IsAuth():
			return writeErrorWithLDAP(c, fiber.StatusUnauthorized, ErrorErrorUnauthorized,
				"The directory rejected the bind.", ldapErr.Error(), ldapErr)
		case ldapErr.IsConstraintViolation():
			return writeErrorWithLDAP(c, fiber.StatusUnprocessableEntity, ErrorErrorConstraintViolation,
				"The directory rejected the change.", ldapErr.Error(), ldapErr)
		default:
			// "Returned an error" is wrong when nothing was returned. The
			// header badge shows this sentence and nothing else, and a
			// connection that died and a directory that refused are two
			// different things to go and look at.
			message := "The directory returned an error."
			if ldapErr.IsClientSide() {
				message = "The directory did not answer."
			}
			return writeErrorWithLDAP(c, fiber.StatusBadGateway, ErrorErrorUpstream,
				message, ldapErr.Error(), ldapErr)
		}
	}

	var syntaxErr *ldif.SyntaxError
	if errors.As(err, &syntaxErr) {
		return writeError(c, fiber.StatusBadRequest, ErrorErrorBadRequest,
			"The LDIF could not be parsed.", syntaxErr.Error())
	}
	var urlErr *ldif.ErrURLReference
	if errors.As(err, &urlErr) {
		return writeError(c, fiber.StatusBadRequest, ErrorErrorBadRequest,
			"The LDIF references a URL, which Alder does not fetch.", urlErr.Error())
	}
	if errors.Is(err, directory.ErrEmptyChange) {
		return writeError(c, fiber.StatusBadRequest, ErrorErrorBadRequest,
			"Nothing changed, so there is nothing to apply.", "")
	}
	if errors.Is(err, session.ErrNotFound) {
		return writeError(c, fiber.StatusUnauthorized, ErrorErrorUnauthorized,
			"The session has expired. Connect again.", "")
	}

	// Anything unrecognised is logged in full and reported in outline. The
	// server's internal detail is not the browser's business.
	s.logger.ErrorContext(c.UserContext(), "request failed", "path", c.Path(), "error", err)
	return writeError(c, fiber.StatusInternalServerError, ErrorErrorInternal,
		"Something went wrong in Alder. The reason is in its log.", "")
}

// failChange is fail() for a change that the directory refused.
//
// A result code on its own rarely tells an operator what to do; knowing what was
// being attempted usually does. Everything else about the response is identical,
// so a caller that ignores the hint sees no difference.
func (s *Server) failChange(
	c *fiber.Ctx, err error, record directory.ChangeRecord, caps directory.Capabilities,
) error {
	var ldapErr *ldapdriver.Error
	if errors.As(err, &ldapErr) {
		if hint := ldapHint(ldapErr.Code, record, caps); hint != "" {
			c.Locals(hintLocal, hint)
		}
		// And where to look about it, which is a thing Alder can answer since
		// it learned to read access rules and password policies.
		if remedy := ldapRemedy(ldapErr.Code, record, caps); remedy != nil {
			c.Locals(remedyLocal, remedy)
		}
	}
	return s.fail(c, err)
}

// hintLocal carries the explanation from failChange to the writer below without
// threading it through every error path that has nothing to explain.
const hintLocal = "alder.ldap.hint"

// remedyLocal carries where to look, the same way.
const remedyLocal = "alder.ldap.remedy"

func writeErrorWithLDAP(c *fiber.Ctx, status int, code ErrorError, message, detail string, ldapErr *ldapdriver.Error) error {
	body := Error{Error: code, Message: message, Detail: &detail}
	// A result code only when the directory produced one. go-ldap numbers its
	// own client-side conditions from 200 in the same field, and sending one
	// of those put "LDAP result code 200" on the screen for a connection that
	// had died -- a number the server never said, that reads as success.
	if !ldapErr.IsClientSide() {
		n := int(ldapErr.Code)
		body.LdapCode = &n
	}
	// The server's own words, which the driver keeps only for a refused
	// write about the change's content.
	if ldapErr.Diagnostic != "" {
		body.ServerMessage = ptr(ldapErr.Diagnostic)
	}
	if hint, ok := c.Locals(hintLocal).(string); ok && hint != "" {
		body.Hint = &hint
	}
	if remedy, ok := c.Locals(remedyLocal).(*Remedy); ok && remedy != nil {
		body.Remedy = remedy
	}
	return c.Status(status).JSON(body)
}

// ErrorHandler answers the errors no handler wrote itself: a request that
// matched no route or method, a body over the limit, a parameter the
// generated wrapper could not parse, a panic. Every one of them used to answer
// "internal" with a status text, which named neither the problem nor the
// parameter, and claimed a fault in Alder for a request that was wrong.
func ErrorHandler(logger *slog.Logger) fiber.ErrorHandler {
	return func(c *fiber.Ctx, err error) error {
		status := fiber.StatusInternalServerError
		var fe *fiber.Error
		if errors.As(err, &fe) {
			status = fe.Code
		}
		code, message := ErrorErrorInternal, "Something went wrong in Alder. The reason is in its log."
		switch status {
		case fiber.StatusBadRequest:
			code, message = ErrorErrorBadRequest, "The request could not be read."
		case fiber.StatusNotFound:
			code, message = ErrorErrorNotFound, "There is no such API path."
		case fiber.StatusMethodNotAllowed:
			code, message = ErrorErrorMethodNotAllowed, "That method is not allowed on this path."
		case fiber.StatusRequestEntityTooLarge:
			code, message = ErrorErrorTooLarge, "The request body is larger than this Alder accepts."
		}
		if status >= fiber.StatusInternalServerError {
			logger.Error("unhandled request error", "path", c.Path(), "status", status, "error", err)
			return writeError(c, status, code, message, "")
		}
		logger.Debug("request refused before a handler", "path", c.Path(), "status", status, "error", err)
		// The wrapper's message names the parameter ("Invalid format for
		// parameter limit: ..."); a bare status text adds nothing.
		detail := ""
		if fe != nil && fe.Message != http.StatusText(status) {
			detail = fe.Message
		}
		return writeError(c, status, code, message, detail)
	}
}

// badRequest is the common "the client sent something unusable" reply.
func badRequest(c *fiber.Ctx, message, detail string) error {
	return writeError(c, fiber.StatusBadRequest, ErrorErrorBadRequest, message, detail)
}

// parseDN parses a user-supplied DN and writes a 400 if it does not parse.
//
// Every DN entering the API goes through this. There is no path where a string
// from a query parameter is concatenated into a DN, which is rule 2 of the
// charter enforced at the boundary.
func parseDNParam(c *fiber.Ctx, raw string) (dn.DN, bool) {
	d, err := dn.Parse(raw)
	if err != nil {
		_ = badRequest(c, "That is not a valid distinguished name.", err.Error())
		return nil, false
	}
	return d, true
}
