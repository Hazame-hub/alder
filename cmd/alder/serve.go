package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/compress"
	"github.com/gofiber/fiber/v2/middleware/helmet"
	"github.com/gofiber/fiber/v2/middleware/recover"
	"github.com/spf13/cobra"

	"github.com/hazame-hub/alder/internal/allowlist"
	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/cli"
	"github.com/hazame-hub/alder/internal/entrytemplate"
	"github.com/hazame-hub/alder/internal/reqlog"
	"github.com/hazame-hub/alder/internal/signing"
	"github.com/hazame-hub/alder/internal/web"
)

type serveOptions struct {
	addr        string
	tlsCert     string
	tlsKey      string
	allowHTTP   bool
	allowPlain  bool
	readOnly    bool
	trustedKeys []string
	requireSig  bool
	logLevel    string
	logFormat   string
	logHeader   string
	sourceURL   string
	idleTimeout time.Duration
	maxLifetime time.Duration

	allowedTargets string
	maxInFlight    int
	maxSessions    int
	templates      string
}

func serveCmd() *cobra.Command {
	var o serveOptions

	cmd := &cobra.Command{
		Use:   "serve",
		Short: "Start the Alder web UI and API",
		Long: "Starts the HTTP server that serves the single-page application and\n" +
			"the API it talks to.\n\n" +
			"Alder holds directory credentials in memory for the life of a browser\n" +
			"session, so it serves HTTPS by default. Pass --tls-cert and --tls-key,\n" +
			"or terminate TLS in front of it and pass --allow-http.\n\n" +
			"Every flag also reads an environment variable: the flag name upper-cased\n" +
			"with dashes as underscores, behind ALDER_. --allowed-targets reads\n" +
			"ALDER_ALLOWED_TARGETS. A flag given on the command line wins.",
		PreRunE: func(cmd *cobra.Command, _ []string) error {
			return applyEnvFromOS(cmd.Flags())
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runServe(cmd.Context(), o)
		},
	}

	f := cmd.Flags()
	f.StringVar(&o.addr, "addr", ":8443", "address to listen on")
	f.StringVar(&o.tlsCert, "tls-cert", "", "PEM certificate chain to serve with")
	f.StringVar(&o.tlsKey, "tls-key", "", "PEM private key to serve with")
	f.BoolVar(&o.allowHTTP, "allow-http", false,
		"serve plain HTTP. Only safe behind a reverse proxy that terminates TLS")
	f.BoolVar(&o.allowPlain, "i-know-this-is-insecure", false,
		"permit connecting to a directory over plaintext LDAP")
	f.StringArrayVar(&o.trustedKeys, "trusted-keys", nil,
		"a PEM public key file, or a directory of .pem files, whose signatures this server trusts. Repeatable. Public keys only: Alder never signs")
	f.BoolVar(&o.requireSig, "require-signature", false,
		"refuse a snapshot, package, bundle or artifact that is not signed by a trusted key")
	f.BoolVar(&o.readOnly, "read-only", false,
		"refuse every write, whatever the directory would have allowed")
	f.StringVar(&o.logLevel, "log-level", "info", "debug, info, warn or error")
	f.StringVar(&o.logFormat, "log-format", "text", "text or json")
	f.StringVar(&o.logHeader, "log-request-header", "",
		"a request header, such as X-Request-Id, whose value goes on every log line written "+
			"while answering that request, as request_header. A correlation key for the proxy's "+
			"access log, trusted for nothing. Headers that carry credentials are refused")
	// Alder is AGPL-3.0. If you run a modified build and let others use it over
	// a network, section 13 requires you to offer them its source; this is where
	// you say where that is.
	f.StringVar(&o.sourceURL, "source-url", "",
		"where this build's source can be obtained (required for a modified build)")
	f.DurationVar(&o.idleTimeout, "session-idle-timeout", 30*time.Minute,
		"close a session that has not been used for this long")
	f.DurationVar(&o.maxLifetime, "session-max-lifetime", 12*time.Hour,
		"close a session this long after it was opened, however active")
	// Off by default. Alder is normally run beside the directory by the person
	// who owns both, and a mandatory allowlist would be a configuration step
	// before the first useful screen. It is one variable to turn on.
	f.StringVar(&o.allowedTargets, "allowed-targets", "",
		"comma-separated directories this instance may connect to, written as host, "+
			"host:port, or an ldap:// or ldaps:// URL. Empty permits any. A host "+
			"given without a port permits that host on any port")
	f.IntVar(&o.maxInFlight, "max-in-flight", api.DefaultMaxInFlight,
		"how many API requests to answer at once. A request that waits longer than "+
			"five seconds for a slot is refused with 503. Negative turns the bound off")
	f.IntVar(&o.maxSessions, "max-sessions", api.DefaultMaxSessions,
		"how many directory connections to hold at once: sessions, and the reference server "+
			"a session may attach. A connection beyond it is refused with 503 until one closes "+
			"or times out. Negative turns the bound off")
	f.StringVar(&o.templates, "templates", "",
		"a directory of *.template.yaml entry templates, offered as \"New user\" and \"New group\" "+
			"beside the built-in ones. A file replaces a built-in of the same name. Read at start")

	return cmd
}

func runServe(ctx context.Context, o serveOptions) error {
	logger, err := newLogger(o.logLevel, o.logFormat)
	if err != nil {
		return err
	}
	// Checked before anything listens: a name that would log a credential is
	// refused, not warned about.
	if o.logHeader != "" {
		if err := reqlog.CheckName(o.logHeader); err != nil {
			return err
		}
	}
	slog.SetDefault(logger)

	serveTLS := o.tlsCert != "" && o.tlsKey != ""
	switch {
	case o.tlsCert != "" && o.tlsKey == "":
		return errors.New("--tls-cert needs --tls-key: the private key the certificate was issued for")
	case o.tlsKey != "" && o.tlsCert == "":
		return errors.New("--tls-key needs --tls-cert: the certificate chain to serve with it")
	case serveTLS:
	case o.allowHTTP:
		// Said once, loudly, at startup. A password crossing a plain HTTP
		// connection is the failure this whole design is meant to avoid, and
		// the operator should have to have decided to accept it.
		logger.Warn("serving plain HTTP: bind passwords will cross the network unencrypted " +
			"unless something in front of Alder is terminating TLS")
	default:
		return errors.New("refusing to start without TLS.\n" +
			"Pass --tls-cert and --tls-key, or --allow-http if a reverse proxy in front of\n" +
			"Alder terminates TLS. Alder holds directory bind credentials for the life of a\n" +
			"session and will not carry them over a plaintext connection by default")
	}
	if o.allowPlain {
		logger.Warn("plaintext LDAP connections are permitted (--i-know-this-is-insecure)")
	}
	if o.readOnly {
		logger.Info("running read-only; every write will be refused")
	}
	if !web.Built() {
		logger.Warn("the single-page application is not built into this binary; " +
			"the API is live but the UI is a placeholder. Run \"task web\"")
	}

	// Parsed before anything listens. An allowlist with a typo in it permits
	// one host fewer than the operator wrote down, and finding that out at the
	// first connection attempt is worse than not starting.
	allowed, err := allowlist.Parse(o.allowedTargets)
	if err != nil {
		return err
	}
	if allowed.Enabled() {
		logger.Info("restricting directory connections",
			"allowed_targets", strings.Join(allowed.Endpoints(), ","))
	} else {
		// Said once, because it is the difference between a tool on a laptop
		// and a service reachable by other people.
		logger.Info("no target allowlist configured: this instance will connect " +
			"to any directory a caller names (--allowed-targets)")
	}

	// Parsed before anything listens, for the same reason the allowlist is: a
	// key file that does not exist is an operator's mistake, and finding it out
	// when the first signed document arrives is worse than not starting.
	trusted, err := signing.LoadTrustedKeys(o.trustedKeys)
	if err != nil {
		return serveFailed(err)
	}
	switch {
	case len(trusted) > 0:
		logger.Info("trusting signatures", "keys", strings.Join(trusted.IDs(), ","))
	case o.requireSig:
		return fmt.Errorf("--require-signature was given with no --trusted-keys, " +
			"so every document would be refused")
	}

	// Read before anything listens: a template file with a mistake in it
	// would otherwise be a "New user" that is not the one the operator wrote.
	templates, err := entrytemplate.Load(o.templates)
	if err != nil {
		return serveFailed(err)
	}
	if o.templates != "" {
		logger.Info("entry templates loaded", "dir", o.templates, "count", len(templates.All()))
	}

	server := api.NewServer(logger, api.Config{
		// The cookie's Secure attribute must match how the browser reaches
		// Alder, which behind a proxy is HTTPS even though this process speaks
		// HTTP. --allow-http is the operator saying "a proxy is in front", so
		// the cookie stays Secure unless they are running HTTP end to end.
		Secure:             serveTLS || !isLoopback(o.addr),
		AllowPlaintextLDAP: o.allowPlain,
		ReadOnly:           o.readOnly,
		IdleTimeout:        o.idleTimeout,
		MaxLifetime:        o.maxLifetime,
		AllowedTargets:     allowed,
		MaxInFlight:        o.maxInFlight,
		MaxSessions:        o.maxSessions,
		SourceURL:          o.sourceURL,
		TrustedKeys:        trusted,
		RequireSignature:   o.requireSig,
		Templates:          templates,
		Version:            buildVersion(),
	})
	defer server.Close()

	app := fiber.New(fiber.Config{
		AppName:               "Alder " + buildVersion(),
		DisableStartupMessage: true,
		// Fiber's default error handler renders errors as plain text; the API
		// answers JSON everywhere, including for a panic.
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			var fe *fiber.Error
			if errors.As(err, &fe) {
				code = fe.Code
			}
			logger.Error("unhandled request error", "path", c.Path(), "status", code, "error", err)
			return c.Status(code).JSON(fiber.Map{
				"error":   "internal",
				"message": http.StatusText(code),
			})
		},
		ReadTimeout:  60 * time.Second,
		WriteTimeout: 60 * time.Second,
		IdleTimeout:  120 * time.Second,
		// An LDIF import is the largest thing a client sends.
		BodyLimit: 16 << 20,
	})

	app.Use(recover.New())
	if o.logHeader != "" {
		logger.Info("logging a request header on each request's lines",
			"header", o.logHeader, "attribute", reqlog.Attribute)
		app.Use(reqlog.Middleware(o.logHeader))
	}
	app.Use(requestLogger(logger))
	app.Use(helmet.New(helmet.Config{
		// The SPA is served from this origin and loads nothing from anywhere
		// else. Saying so removes script injection as a way to exfiltrate a
		// directory to a third party.
		ContentSecurityPolicy: "default-src 'self'; " +
			"script-src 'self'; " +
			"style-src 'self' 'unsafe-inline'; " +
			"img-src 'self' data: blob:; " +
			"font-src 'self'; " +
			"connect-src 'self'; " +
			"object-src 'none'; " +
			"base-uri 'none'; " +
			"form-action 'self'; " +
			"frame-ancestors 'none'",
		ReferrerPolicy:          "no-referrer",
		XFrameOptions:           "DENY",
		CrossOriginOpenerPolicy: "same-origin",
	}))
	app.Use(compress.New())

	app.Get("/healthz", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{"status": "ok", "version": buildVersion()})
	})

	// Order matters: the API first, then the SPA, which answers every
	// unrecognised path with index.html so client-side routing survives a hard
	// refresh.
	server.Register(app)
	web.Register(app)

	// The key pair is loaded and the address bound before "listening" is
	// logged: a supervisor that waits for that line must never see it from a
	// server that is about to fail to start.
	var tlsConfig *tls.Config
	if serveTLS {
		cert, err := tls.LoadX509KeyPair(o.tlsCert, o.tlsKey)
		if err != nil {
			return serveFailed(fmt.Errorf("cannot load --tls-cert %s with --tls-key %s: %w", o.tlsCert, o.tlsKey, err))
		}
		tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{cert}}
	}
	var lc net.ListenConfig
	ln, err := lc.Listen(ctx, app.Config().Network, o.addr)
	if err != nil {
		return serveFailed(fmt.Errorf("cannot listen on %s: %w", o.addr, err))
	}
	scheme := "http"
	if tlsConfig != nil {
		ln = tls.NewListener(ln, tlsConfig)
		scheme = "https"
	}
	logger.Info("alder is listening",
		"url", fmt.Sprintf("%s://%s", scheme, displayAddr(o.addr)),
		"version", buildVersion(),
		"read_only", o.readOnly)
	errc := make(chan error, 1)
	go func() {
		errc <- app.Listener(ln)
	}()

	sigc := make(chan os.Signal, 1)
	signal.Notify(sigc, os.Interrupt, syscall.SIGTERM)

	select {
	case err := <-errc:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return serveFailed(err)
		}
		return nil
	case sig := <-sigc:
		logger.Info("shutting down", "signal", sig.String())
	case <-ctx.Done():
		logger.Info("shutting down")
	}

	// Shutting down closes every directory connection, which is what discards
	// the credentials held for them.
	if err := app.ShutdownWithTimeout(10 * time.Second); err != nil {
		return serveFailed(fmt.Errorf("shutdown: %w", err))
	}
	return nil
}

// serveFailed marks a failure that is not the command line's fault -- the
// address is taken, a key file cannot be read, shutdown did not finish -- as
// exit 8. Anything else alder serve returns is a mistake in how it was
// started, which Execute reports as exit 7.
func serveFailed(err error) error {
	return &cli.ExitError{Code: cli.ExitFailed, Local: "serve", Message: err.Error()}
}

// requestLogger logs one line per request.
//
// It logs the method, the path and the status. It does not log the query
// string, because a DN is in there and a DN names a person; and it never sees
// a body, because a body carries passwords.
func requestLogger(logger *slog.Logger) fiber.Handler {
	return func(c *fiber.Ctx) error {
		started := time.Now()
		err := c.Next()
		logger.DebugContext(c.UserContext(), "request",
			"method", c.Method(),
			"path", c.Path(),
			"status", c.Response().StatusCode(),
			"duration", time.Since(started).Round(time.Millisecond).String())
		return err
	}
}

func newLogger(level, format string) (*slog.Logger, error) {
	var lvl slog.Level
	switch strings.ToLower(level) {
	case "debug":
		lvl = slog.LevelDebug
	case "info":
		lvl = slog.LevelInfo
	case "warn", "warning":
		lvl = slog.LevelWarn
	case "error":
		lvl = slog.LevelError
	default:
		return nil, fmt.Errorf("unknown log level %q: use debug, info, warn or error", level)
	}
	opts := &slog.HandlerOptions{Level: lvl}
	switch strings.ToLower(format) {
	case "json":
		return slog.New(reqlog.Handler(slog.NewJSONHandler(os.Stderr, opts))), nil
	case "text":
		return slog.New(reqlog.Handler(slog.NewTextHandler(os.Stderr, opts))), nil
	default:
		return nil, fmt.Errorf("unknown log format %q: use text or json", format)
	}
}

// isLoopback reports whether an address binds only to the loopback interface.
// It decides whether the session cookie may drop its Secure attribute, which is
// otherwise a browser-enforced refusal to store it over plain HTTP.
//
// The address is split with net.SplitHostPort, not at the first colon: an IPv6
// address is all colons, and "[::1]:8443" cut at the first one has the host
// "[", which is not loopback, so the cookie kept its Secure attribute and a
// browser on plain HTTP refused to store it.
func isLoopback(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// displayAddr renders a listen address as something clickable in a terminal.
func displayAddr(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return addr
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "localhost"
	}
	if _, err := strconv.Atoi(port); err != nil {
		return addr
	}
	return net.JoinHostPort(host, port)
}
