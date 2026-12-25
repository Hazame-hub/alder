package cli

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/spf13/cobra"

	"github.com/hazame-hub/alder/internal/envflags"
)

// alder search and alder get: the ad-hoc reads the client lacked. They run
// the same requests as a project's saved search (GET /export/ldif, or
// POST /search with --json), so what they print is what the web interface's
// export and search return; nothing is searched or rendered here.

type readOptions struct {
	base       string
	scope      string
	attributes []string
	limit      int
	json       bool
}

// maxReadLimit is the most entries one read returns, as for a saved search.
const maxReadLimit = 10000

func searchCmd(env *Env) *cobra.Command {
	var conn connection
	var o readOptions
	cmd := command(env, &cobra.Command{
		Use:   "search FILTER --base DN",
		Short: "Search the directory and print the entries as LDIF or JSON",
		Long: "Searches below --base with an RFC 4515 filter through a running Alder\n" +
			"server, and writes the entries to standard output: as LDIF, exactly what\n" +
			"the web interface's export writes, or with --json as the array POST\n" +
			"/search returns. Sensitive attributes are never asked for, and never\n" +
			"written. A search that stopped at --limit says so on standard error.\n\n" +
			"  alder search '(uid=alice)' --base ou=people,dc=example,dc=com\n" +
			"  alder search '(objectClass=groupOfNames)' --base dc=example,dc=com --attributes cn,member --json\n\n" +
			"Exit status: 0 the search ran (whether or not it matched anything), 7 usage\n" +
			"error, 8 the directory refused the search or another failure.",
		Args: argsBetween(1, 1, "one filter, such as '(uid=alice)'"),
	}, func(ctx context.Context, args []string) error {
		return runRead(ctx, env, &conn, o, searchSpec{name: args[0], base: o.base, scope: o.scope,
			filter: args[0], attributes: o.attributes, limit: o.limit})
	})
	conn.registerAPI(cmd)
	conn.registerDirectory(cmd)
	f := cmd.Flags()
	f.StringVar(&o.base, "base", "", "the DN to search below")
	f.StringVar(&o.scope, "scope", "sub", "sub, one or base")
	f.StringSliceVar(&o.attributes, "attributes", nil, "the attributes to ask for, comma-separated (default: every user attribute)")
	f.IntVar(&o.limit, "limit", 1000, "the most entries to return, up to 10000")
	f.BoolVar(&o.json, "json", false, "write the entries as one JSON array instead of LDIF")
	envflags.Exclude(f, "base", "scope", "attributes", "limit", "json")
	return cmd
}

func getCmd(env *Env) *cobra.Command {
	var conn connection
	var o readOptions
	cmd := command(env, &cobra.Command{
		Use:   "get DN",
		Short: "Print one entry as LDIF or JSON",
		Long: "Reads the entry at DN through a running Alder server and writes it to\n" +
			"standard output: as LDIF, exactly what the web interface's export writes,\n" +
			"or with --json as POST /search returns it. Sensitive attributes are never\n" +
			"asked for, and never written.\n\n" +
			"  alder get uid=alice,ou=people,dc=example,dc=com\n\n" +
			"Exit status: 0 the entry was written, 3 there is no entry at DN, 7 usage\n" +
			"error, 8 the directory refused the read or another failure.",
		Args: argsBetween(1, 1, "one DN"),
	}, func(ctx context.Context, args []string) error {
		return runRead(ctx, env, &conn, o, searchSpec{name: args[0], base: args[0], scope: "base",
			filter: "(objectClass=*)", attributes: o.attributes, limit: 1, single: true})
	})
	conn.registerAPI(cmd)
	conn.registerDirectory(cmd)
	f := cmd.Flags()
	f.StringSliceVar(&o.attributes, "attributes", nil, "the attributes to ask for, comma-separated (default: every user attribute)")
	f.BoolVar(&o.json, "json", false, "write the entry as JSON instead of LDIF")
	envflags.Exclude(f, "attributes", "json")
	return cmd
}

func runRead(ctx context.Context, env *Env, conn *connection, o readOptions, s searchSpec) (err error) {
	defer func() { err = asJSON(env, o.json, err) }()
	if strings.TrimSpace(s.base) == "" {
		return usagef("--base is required: the DN to search below")
	}
	switch s.scope {
	case "sub", "one", "base":
	default:
		return usagef("--scope must be sub, one or base, not %q", s.scope)
	}
	if s.limit < 1 || s.limit > maxReadLimit {
		return usagef("--limit must be between 1 and %d", maxReadLimit)
	}
	if err := conn.check(false); err != nil {
		return err
	}
	ctx, cancel := conn.bound(ctx)
	defer cancel()
	r, err := conn.open(ctx, env)
	if err != nil {
		return err
	}
	defer r.close()

	if o.json {
		err = searchJSON(ctx, env, r, s)
	} else {
		err = searchLDIF(ctx, env, r, s)
	}
	// A script asking for one entry wants "not there" as an answer of its
	// own, not as a failure among others.
	if s.single && refusedAs(err, "not_found") {
		return noEntry(s)
	}
	return err
}

func noEntry(s searchSpec) *ExitError {
	return notApplicable("not_found", "there is no entry at %s", safe(s.base))
}

// refusedAs reports an error that is Alder's refusal with that code.
func refusedAs(err error, code string) bool {
	var exit *ExitError
	if !errors.As(err, &exit) || len(exit.Server) == 0 {
		return false
	}
	var e struct {
		Error string `json:"error"`
	}
	return json.Unmarshal(exit.Server, &e) == nil && e.Error == code
}
