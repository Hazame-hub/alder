package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/hazame-hub/alder/internal/apiclient"
	"github.com/hazame-hub/alder/internal/envflags"
	"github.com/hazame-hub/alder/internal/ldif"
	"github.com/hazame-hub/alder/internal/schema"
)

// alder search and alder get: the ad-hoc reads the client lacked. They run
// the same requests as a project's saved search (GET /export/ldif, or
// POST /search with --json), and print what a person at a terminal or a
// script wants from one read: the entries as plain LDIF, with objectClass
// first and the other attributes in a stable order whichever server answered,
// or as compact JSON. The export's header and trailer are a file's, and are
// written only with --comments.

type readOptions struct {
	base       string
	scope      string
	attributes []string
	limit      int
	json       bool
	comments   bool
	output     string
	force      bool
}

// maxReadLimit is the most entries one read returns, as for a saved search.
const maxReadLimit = 10000

func searchCmd(env *Env) *cobra.Command {
	var conn connection
	var o readOptions
	cmd := command(env, &cobra.Command{
		Use:   "search FILTER --base DN [-o FILE]",
		Short: "Search the directory and print the entries as LDIF or JSON",
		Long: "Searches below --base with an RFC 4515 filter through a running Alder\n" +
			"server, and writes the entries as plain LDIF: objectClass first, then the\n" +
			"attributes asked for in the order given, then the rest by name, the same on\n" +
			"every server. --comments keeps the header and trailer the web interface's\n" +
			"export writes around them. --json writes one array of entries, each\n" +
			"{\"dn\": ..., \"attributes\": {NAME: [VALUE, ...]}}, with the names of\n" +
			"attributes whose values are base64 (binary) listed under \"base64\".\n" +
			"Sensitive attributes are never asked for, and never written. A search that\n" +
			"stopped at --limit, or that matched nothing, says so on standard error.\n\n" +
			"-o FILE writes the entries to FILE instead of standard output, created\n" +
			"readable only by its owner; --force replaces an existing file.\n\n" +
			"  alder search '(uid=alice)' --base ou=people,dc=example,dc=com\n" +
			"  alder search '(objectClass=groupOfNames)' --base dc=example,dc=com --attributes cn,member --json\n\n" +
			"Exit status: 0 the search ran (whether or not it matched anything), 3 there\n" +
			"is no entry at --base, 7 usage error, 8 the directory refused the search or\n" +
			"another failure.",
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
	registerReadOutput(f, &o, "write the entries as one JSON array instead of LDIF")
	envflags.Exclude(f, "base", "scope", "attributes", "limit", "json", "comments", "output", "force")
	return cmd
}

func getCmd(env *Env) *cobra.Command {
	var conn connection
	var o readOptions
	cmd := command(env, &cobra.Command{
		Use:   "get DN [-o FILE]",
		Short: "Print one entry as LDIF or JSON",
		Long: "Reads the entry at DN through a running Alder server and writes it as plain\n" +
			"LDIF: objectClass first, then the attributes asked for in the order given,\n" +
			"then the rest by name, the same on every server. --comments keeps the header\n" +
			"and trailer the web interface's export writes around it. --json writes one\n" +
			"object, {\"dn\": ..., \"attributes\": {NAME: [VALUE, ...]}}, with the names of\n" +
			"attributes whose values are base64 (binary) listed under \"base64\".\n" +
			"Sensitive attributes are never asked for, and never written. An attribute\n" +
			"named in --attributes that the entry does not have is said on standard\n" +
			"error.\n\n" +
			"-o FILE writes the entry to FILE instead of standard output, created\n" +
			"readable only by its owner; --force replaces an existing file.\n\n" +
			"  alder get uid=alice,ou=people,dc=example,dc=com\n" +
			"  alder get uid=alice,ou=people,dc=example,dc=com --attributes cn,mail --json\n\n" +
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
	registerReadOutput(f, &o, "write the entry as one JSON object instead of LDIF")
	envflags.Exclude(f, "attributes", "json", "comments", "output", "force")
	return cmd
}

func registerReadOutput(f *pflag.FlagSet, o *readOptions, jsonUsage string) {
	f.BoolVar(&o.json, "json", false, jsonUsage)
	f.BoolVar(&o.comments, "comments", false, "keep the export's header and trailer comments around the LDIF")
	f.StringVarP(&o.output, "output", "o", "", "write to this file instead of standard output")
	f.BoolVar(&o.force, "force", false, "replace --output if it already exists")
}

// what is how messages name the read: a get reads an entry, a search runs.
func (s searchSpec) what() string {
	if s.single {
		return "reading the entry " + s.name
	}
	return "running the search " + s.name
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
	switch {
	case o.json && o.comments:
		return usagef("--comments keeps the export's comments around LDIF; --json writes no comments")
	case o.force && o.output == "":
		return usagef("--force replaces the --output file, and none was given")
	}
	if o.output != "" {
		if err := refuseExisting(o.output, o.force); err != nil {
			return err
		}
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

	read := func(w io.Writer) (int, error) {
		switch {
		case o.json:
			return readJSON(ctx, env, r, w, s)
		case o.comments:
			return readExport(ctx, env, r, w, s)
		}
		return readLDIF(ctx, env, r, w, s)
	}
	if o.output == "" || o.output == "-" {
		_, err = read(env.Stdout)
		return err
	}
	n := 0
	err = writeFile(o.output, o.force, func(w io.Writer) error {
		var readErr error
		n, readErr = read(w)
		if readErr == nil && n == 0 {
			// Matched nothing: no file stands for an empty answer.
			return errNothingWritten
		}
		return readErr
	}, func(*os.File) error { return nil })
	if errors.Is(err, errNothingWritten) {
		return nil
	}
	if err != nil {
		return err
	}
	writef(env.Stderr, "Wrote %s to %s\n", plural(n, "entry", "entries"), o.output)
	return nil
}

var errNothingWritten = errors.New("nothing matched")

// noEntry is a get's "not there", and a search's base that is not there:
// one answer of its own, the same whichever server was asked.
func noEntry(s searchSpec) *ExitError {
	if s.single {
		return notApplicable("not_found", "there is no entry at %s", safe(s.base))
	}
	return notApplicable("not_found", "there is no entry at %s, the search's base", safe(s.base))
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

// matchedNothing is the answer to a read that found nothing: for a get, or a
// search whose base is not there, "no entry" (exit 3); for a search below a
// base that exists, a line on standard error and success. The servers do not
// agree on a missing base -- OpenLDAP answers noSuchObject, 389 DS can answer
// an empty result -- so the base is asked about on its own.
func matchedNothing(ctx context.Context, env *Env, r *remote, s searchSpec) error {
	if s.single {
		return noEntry(s)
	}
	exists, err := baseExists(ctx, r, s.base)
	if err != nil {
		return err
	}
	if !exists {
		return noEntry(s)
	}
	writef(env.Stderr, "alder: %s matched no entry below %s\n", safe(s.name), safe(s.base))
	return nil
}

// baseExists reads the base alone, which every server answers the same way:
// the entry, or nothing.
func baseExists(ctx context.Context, r *remote, base string) (bool, error) {
	matched, err := searchMatches(ctx, r, searchSpec{base: base, scope: "base", filter: "(objectClass=*)"})
	var status statusError
	if errors.As(err, &status) && (status.code == http.StatusNotFound || status.code == http.StatusBadRequest) {
		return false, nil
	}
	if err != nil {
		return false, failf("unexpected_response", "could not tell whether %s exists: %v", safe(base), err)
	}
	return matched, nil
}

// readExport writes the export as the web interface's export writes it,
// header and trailer included: alder get --comments and alder search
// --comments.
func readExport(ctx context.Context, env *Env, r *remote, w io.Writer, s searchSpec) (int, error) {
	res, err := openExport(ctx, env, r, s)
	if err != nil || res == nil {
		return 0, err
	}
	defer func() { _ = res.Body.Close() }()
	tail := &tailWriter{w: w}
	if _, err := io.Copy(tail, res.Body); err != nil {
		return 0, failf("incomplete_export", "%s stopped before its last entry: %v", s.what(), err)
	}
	return exportCount(tail.String()), exportEnd(env, s, tail.String())
}

// readLDIF writes the export's entries as plain LDIF, in a stable attribute
// order, with none of the export's comments.
func readLDIF(ctx context.Context, env *Env, r *remote, w io.Writer, s searchSpec) (int, error) {
	res, err := openExport(ctx, env, r, s)
	if err != nil || res == nil {
		return 0, err
	}
	defer func() { _ = res.Body.Close() }()
	tail := &tailWriter{w: io.Discard}
	in := ldif.NewReader(io.TeeReader(res.Body, tail))
	out := ldif.NewWriter(w)
	n := 0
	for {
		rec, readErr := in.Read()
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			// The trailer says why, if the server wrote one.
			if endErr := exportEnd(env, s, tail.String()); endErr != nil {
				return n, endErr
			}
			return n, failf("incomplete_export", "what Alder sent while %s is not LDIF: %v", s.what(), readErr)
		}
		rec.Attrs = orderAttributes(rec.Attrs, s.attributes)
		if s.single {
			warnMissing(env, s, rec.Attrs)
		}
		if err := out.WriteRecord(rec); err != nil {
			return n, failf("output", "cannot write the entries: %v", err)
		}
		n++
	}
	return n, exportEnd(env, s, tail.String())
}

// openExport asks for the export, and answers "nothing matched" itself:
// a nil response with a nil error means there is nothing to write.
func openExport(ctx context.Context, env *Env, r *remote, s searchSpec) (*http.Response, error) {
	scope := apiclient.ExportLdifParamsScope(s.scope)
	params := &apiclient.ExportLdifParams{Dn: s.base, Scope: &scope, Filter: &s.filter, Limit: &s.limit}
	if len(s.attributes) > 0 {
		params.Attributes = ptr(strings.Join(s.attributes, ","))
	}
	res, err := r.api.ExportLdif(ctx, params)
	if err != nil {
		return nil, transportFailure(ctx, s.what(), err)
	}
	if res.StatusCode == http.StatusOK {
		return res, nil
	}
	defer func() { _ = res.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	refused := r.refusal(ctx, s.what(), res, body)
	switch {
	case refusedAs(refused, "not_found"):
		// The base is not there.
		return nil, noEntry(s)
	case res.StatusCode == http.StatusBadRequest:
		// The export answers "nothing matched" as a refusal, since an empty
		// file is not an export. For a read it is an answer: asked again to
		// be sure that is what it was.
		if matched, checkErr := searchMatches(ctx, r, s); checkErr == nil && !matched {
			return nil, matchedNothing(ctx, env, r, s)
		}
	}
	return nil, refused
}

// exportEnd reads the export's trailer: an error in it fails the command,
// and a truncation is said on standard error. Comment lines are the
// server's own: an entry's values are never at the start of a line, so a
// value that says "# ERROR:" cannot read as one.
func exportEnd(env *Env, s searchSpec, tail string) error {
	switch end := "\n" + tail; {
	case strings.Contains(end, "\n# ERROR: "):
		return failf("incomplete_export", "%s did not complete: %s", s.what(), safe(exportError(end)))
	case strings.Contains(end, "\n# WARNING: the result was truncated"):
		writef(env.Stderr, "alder: %s stopped at its limit of %d entries; the directory holds more that match\n",
			safe(s.name), s.limit)
	}
	return nil
}

// exportError is the reason an export's trailer gives.
func exportError(end string) string {
	i := strings.LastIndex(end, "\n# ERROR: ")
	line := end[i+len("\n# ERROR: "):]
	if j := strings.IndexByte(line, '\n'); j >= 0 {
		line = line[:j]
	}
	return strings.TrimSpace(line)
}

// exportCount is the entry count an export's trailer gives, or 0.
func exportCount(tail string) int {
	for _, line := range strings.Split(tail, "\n") {
		var n int
		var word string
		if _, err := fmt.Sscanf(line, "# %d %s", &n, &word); err == nil && (word == "entries" || word == "entry") {
			return n
		}
	}
	return 0
}

// orderAttributes puts objectClass first, then the attributes asked for in
// the order they were asked for, then the rest by name: one order whichever
// server answered, which neither returns of its own accord.
func orderAttributes(attrs []ldif.Attribute, asked []string) []ldif.Attribute {
	rank := map[string]int{"objectclass": 0}
	for i, name := range asked {
		key := strings.ToLower(strings.TrimSpace(name))
		if _, ok := rank[key]; !ok {
			rank[key] = i + 1
		}
	}
	out := append([]ldif.Attribute(nil), attrs...)
	sort.SliceStable(out, func(i, j int) bool {
		a, b := strings.ToLower(out[i].Name), strings.ToLower(out[j].Name)
		ra, aok := rank[a]
		rb, bok := rank[b]
		switch {
		case aok && bok:
			return ra < rb
		case aok != bok:
			return aok
		}
		return a < b
	})
	return out
}

// warnMissing says which attributes a get asked for the entry does not have:
// otherwise a misspelt name reads as an empty value.
func warnMissing(env *Env, s searchSpec, attrs []ldif.Attribute) {
	have := map[string]bool{}
	for _, a := range attrs {
		have[strings.ToLower(a.Name)] = true
	}
	var missing, withheld []string
	for _, name := range s.attributes {
		name = strings.TrimSpace(name)
		switch name {
		case "", "*", "+", "1.1":
			continue
		}
		if have[strings.ToLower(name)] {
			continue
		}
		// A secret is never sent, whether the entry holds one or not:
		// saying the entry "has no userPassword" would be a guess.
		if schema.IsSensitive(schema.BaseName(name)) {
			withheld = append(withheld, name)
			continue
		}
		missing = append(missing, name)
	}
	if len(withheld) > 0 {
		writef(env.Stderr, "alder: %s withheld: Alder never sends a secret's value, so whether %s has one is not shown\n",
			safe(strings.Join(withheld, ", ")), safe(s.base))
	}
	if len(missing) > 0 {
		writef(env.Stderr, "alder: %s has no %s, or this login may not read it\n",
			safe(s.base), safe(strings.Join(missing, ", ")))
	}
}

// readEntry is one entry as get --json and search --json write it: the DN
// and each attribute's values as strings. Values that are not text are
// base64, and their attribute is named under base64; an attribute whose
// values were withheld is named under withheld, without them.
type readEntry struct {
	DN         string              `json:"dn"`
	Attributes map[string][]string `json:"attributes"`
	Base64     []string            `json:"base64,omitempty"`
	Withheld   []string            `json:"withheld,omitempty"`
}

func compactEntry(e apiclient.SearchResultEntry) readEntry {
	out := readEntry{DN: e.Dn, Attributes: map[string][]string{}}
	if e.Attributes == nil {
		return out
	}
	for _, a := range *e.Attributes {
		if a.Withheld != nil && *a.Withheld {
			out.Withheld = append(out.Withheld, a.Name)
			continue
		}
		binary := false
		for _, v := range a.Values {
			if v.Text == nil {
				binary = true
			}
		}
		values := make([]string, 0, len(a.Values))
		for _, v := range a.Values {
			switch {
			case binary && v.Base64 != nil:
				values = append(values, *v.Base64)
			case binary && v.Text != nil:
				values = append(values, base64.StdEncoding.EncodeToString([]byte(*v.Text)))
			case v.Text != nil:
				values = append(values, *v.Text)
			}
		}
		out.Attributes[a.Name] = values
		if binary {
			out.Base64 = append(out.Base64, a.Name)
		}
	}
	sort.Strings(out.Base64)
	sort.Strings(out.Withheld)
	return out
}

// readJSON writes the entries POST /search returns, compacted: one object
// for a get, one array for a search.
func readJSON(ctx context.Context, env *Env, r *remote, w io.Writer, s searchSpec) (int, error) {
	req := apiclient.SearchRequest{BaseDn: s.base, Scope: apiclient.SearchRequestScope(s.scope), Filter: s.filter,
		Limit: ptr(s.limit), PageSize: ptr(min(s.limit, 1000))}
	if len(s.attributes) > 0 {
		req.Attributes = ptr(append([]string{}, s.attributes...))
	}
	res, err := r.api.Search(ctx, req)
	if err != nil {
		return 0, transportFailure(ctx, s.what(), err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		refused := r.refusal(ctx, s.what(), res, body)
		if refusedAs(refused, "not_found") {
			return 0, noEntry(s)
		}
		return 0, refused
	}
	var page struct {
		Entries   []apiclient.SearchResultEntry `json:"entries"`
		Truncated bool                          `json:"truncated"`
		Referrals []string                      `json:"referrals"`
	}
	if err := json.NewDecoder(res.Body).Decode(&page); err != nil {
		return 0, failf("incomplete_search", "what Alder sent while %s is not a search result: %v", s.what(), err)
	}
	if page.Truncated {
		writef(env.Stderr, "alder: %s stopped at its limit of %d entries; the directory holds more that match\n",
			safe(s.name), s.limit)
	}
	if len(page.Referrals) > 0 {
		writef(env.Stderr, "alder: %s met %s, not followed\n", safe(s.name), plural(len(page.Referrals), "referral", "referrals"))
	}
	if len(page.Entries) == 0 {
		if err := matchedNothing(ctx, env, r, s); err != nil {
			return 0, err
		}
	}
	entries := make([]readEntry, 0, len(page.Entries))
	for _, e := range page.Entries {
		entries = append(entries, compactEntry(e))
	}
	var doc []byte
	if s.single {
		attrs := make([]ldif.Attribute, 0, len(entries[0].Attributes))
		for name := range entries[0].Attributes {
			attrs = append(attrs, ldif.Attribute{Name: name})
		}
		warnMissing(env, s, attrs)
		doc, err = json.Marshal(entries[0])
	} else {
		doc, err = json.Marshal(entries)
	}
	if err != nil {
		return 0, failf("output", "cannot encode the entries: %v", err)
	}
	if err := writeDocument(w, doc); err != nil {
		return 0, failf("output", "cannot write the entries: %v", err)
	}
	return len(entries), nil
}

// statusError is a status a check was answered with.
type statusError struct{ code int }

func (e statusError) Error() string { return fmt.Sprintf("status %d", e.code) }

// searchMatches asks whether the search matches anything at all, for the
// only answer the export gives as a refusal.
func searchMatches(ctx context.Context, r *remote, s searchSpec) (bool, error) {
	res, err := r.api.Search(ctx, apiclient.SearchRequest{BaseDn: s.base, Scope: apiclient.SearchRequestScope(s.scope),
		Filter: s.filter, Limit: ptr(1), Attributes: &[]string{"1.1"}})
	if err != nil {
		return false, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return false, statusError{res.StatusCode}
	}
	var page struct {
		Entries []json.RawMessage `json:"entries"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&page); err != nil {
		return false, err
	}
	return len(page.Entries) > 0, nil
}
