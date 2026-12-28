package cli

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/hazame-hub/alder/internal/apiclient"
	"github.com/hazame-hub/alder/internal/envflags"
)

type planOptions struct {
	mode     string
	changes  string
	recovery string
	pkg      string
	// schemaTarget belongs to a package: where an added definition goes on a
	// server that keeps schema in several entries.
	schemaTarget string
	json         bool
	summary      bool
	// detailedExitcode makes "changes pending" an exit status of its own.
	// Only plan has it: apply's 0 already means "applied, or nothing to do".
	detailedExitcode bool

	// out saves the plan (alder plan --out); plan applies a saved one
	// (alder apply --plan).
	out  string
	plan string
	// trusted are the public keys a --plan must be signed by, when named.
	trusted []string
	// minSigners is how many distinct trusted keys must have signed a --plan.
	minSigners int
	// newPasswordFile and newPasswordStdin supply the passwords of a --plan's
	// password changes, one per line in plan order.
	newPasswordFile  string
	newPasswordStdin bool

	yes                 bool
	allowDeletes        bool
	recoveryOut         string
	force               bool
	allowOriginMismatch bool
}

func (o *planOptions) register(cmd *cobra.Command) {
	f := cmd.Flags()
	f.StringVar(&o.mode, "mode", "changes",
		"how the LDIF is read: changes (every record is the operation it states) or desired (the state entries should be in)")
	f.StringVar(&o.changes, "changes", "", "a JSON array of change requests to use instead of LDIF, or - for standard input")
	f.StringVar(&o.recovery, "recovery", "", "a recovery bundle whose compensating changes to plan instead, or - for standard input")
	f.StringVar(&o.pkg, "package", "", "a change package to validate against this directory and plan, or - for standard input")
	f.StringVar(&o.schemaTarget, "schema-target", "",
		"with --package: the schema entry an added definition is written to, where the server keeps schema in several")
	f.BoolVar(&o.json, "json", false, "write JSON to standard output")
	f.BoolVar(&o.summary, "summary", false, "print the counts and not each change")
	envflags.Exclude(f, "mode", "changes", "recovery", "package", "schema-target", "json", "summary")
}

func planCmd(env *Env) *cobra.Command {
	var conn connection
	var o planOptions
	var cmd *cobra.Command
	cmd = command(env, &cobra.Command{
		Use:   "plan [LDIF_FILE | -] | plan --changes FILE | plan --recovery FILE",
		Short: "Show what a set of changes would do, without doing it",
		Long: "Plans an LDIF document, or a JSON array of change requests, against the\n" +
			"directory through a running Alder server. It is the plan the web interface\n" +
			"shows: what each change would do, what cannot be applied and why, what it\n" +
			"touches, and the exact LDIF. Nothing is written.\n\n" +
			"--mode changes (the default, as in the API) reads every record as the exact\n" +
			"operation it states. --mode desired reads the document as the state entries\n" +
			"should be in; an entry it does not mention is never deleted.\n\n" +
			"--package validates a change package against this directory and plans the\n" +
			"changes it says are ready. The package is not rewritten, and nothing another\n" +
			"environment planned is replayed: the plan is made here, against this state.\n\n" +
			"--recovery plans the compensating changes in a recovery bundle written by\n" +
			"alder apply --recovery-out, against the directory as it is now. A change\n" +
			"whose entry has moved on since the original apply is a conflict, never an\n" +
			"overwrite.\n\n" +
			"--output FILE saves the plan of an LDIF document or of --changes, for alder apply\n" +
			"--plan to apply exactly it later, through any Alder, or refuse. It is written\n" +
			"only when every change in it applies, as the plan shown said; exit 4 when the\n" +
			"directory moved while it was being saved. --force replaces an existing file.\n" +
			"A --changes password change is saved without its password: leave newPassword\n" +
			"out, and give it to alder apply --plan.\n\n" +
			"Exit status: 0 planned, 3 some change cannot be applied as written, 7 usage,\n" +
			"8 failure. With --detailed-exitcode: 0 nothing to change, 2 changes pending,\n" +
			"3 some change cannot be applied as written (it wins over 2).",
		Args: argsBetween(0, 1, "at most one LDIF file, or - for standard input"),
	}, func(ctx context.Context, args []string) error {
		return runPlan(ctx, env, &conn, o, cmd.Flags(), args)
	})
	conn.registerAPI(cmd)
	conn.registerDirectory(cmd)
	o.register(cmd)
	registerDetailedExitcode(cmd, &o.detailedExitcode)
	f := cmd.Flags()
	f.StringVarP(&o.out, "output", "o", "", "save the plan to this file, for alder apply --plan")
	// --out was the spelling until 1.43, when --output became the one every
	// command shares. It is kept, hidden, for the scripts that use it.
	f.StringVar(&o.out, "out", "", "the earlier spelling of --output")
	_ = f.MarkHidden("out")
	f.BoolVar(&o.force, "force", false, "replace --output if it already exists")
	envflags.Exclude(f, "output", "out", "force")
	return cmd
}

// registerDetailedExitcode adds --detailed-exitcode to a command that plans.
// It is a flag and not the default because the default is part of the 1.x
// promise: a script that reads 0 as "planned" keeps reading it so.
func registerDetailedExitcode(cmd *cobra.Command, v *bool) {
	f := cmd.Flags()
	f.BoolVar(v, "detailed-exitcode", false,
		"exit 2 when the plan has changes to make, and 0 only when there is nothing to change")
	envflags.Exclude(f, "detailed-exitcode")
}

// planExit is the exit status a plan earns once it has been written. A change
// that cannot be applied as written is 3, and wins over everything: a plan that
// would partly fail is not merely "pending". With --detailed-exitcode, a plan
// with anything to apply is 2, the number terraform plan -detailed-exitcode
// gives it.
func planExit(env *Env, p apiclient.Plan, detailed bool) error {
	if n := blocked(p); n > 0 {
		// The plan is the answer and is already written; this only sets the
		// exit status, so no second JSON document.
		writef(env.Stderr, "alder: %s applied as written\n", plural(n, "change cannot be", "changes cannot be"))
		return &ExitError{Code: ExitNotApplicable}
	}
	if detailed && applicable(p) > 0 {
		return &ExitError{Code: ExitPending}
	}
	return nil
}

func applyCmd(env *Env) *cobra.Command {
	var conn connection
	var o planOptions
	var cmd *cobra.Command
	cmd = command(env, &cobra.Command{
		Use:   "apply [LDIF_FILE | -] | apply --changes FILE | apply --recovery FILE",
		Short: "Plan a set of changes, show the plan, and apply exactly that plan",
		Long: "Plans the input exactly as alder plan does, shows the plan, and asks before\n" +
			"applying it. What is applied is the plan that was shown: each change carries\n" +
			"the token Alder issued for it, and if the directory has moved since, Alder\n" +
			"refuses the whole set and nothing is written. A refused plan is never planned\n" +
			"again and applied without being shown.\n\n" +
			"At a terminal the question is asked on standard error and the default answer\n" +
			"is no. Anywhere else -- a pipe, a CI job, input on standard input -- nothing\n" +
			"is applied unless --yes is given. --yes answers the question and nothing\n" +
			"else: the plan, its checks and the refusal of a stale plan all still apply.\n" +
			"A plan that deletes entries also needs --allow-deletes when --yes answers.\n\n" +
			"--package validates a change package here and applies the plan made from what\n" +
			"is ready, after showing it. There is no way to apply a package without a plan.\n\n" +
			"--recovery-out FILE asks Alder for a recovery bundle: the compensating changes\n" +
			"it can derive from each entry as it was immediately before its change. It is\n" +
			"written only for changes that were applied -- on a run that stops partway,\n" +
			"for those before the failure -- and never replaces a file without --force.\n" +
			"It is not a backup, and it holds no password. apply --recovery FILE plans and\n" +
			"applies a bundle's changes like any other; a bundle made against a directory\n" +
			"that announces itself differently also needs --allow-origin-mismatch.\n\n" +
			"--plan FILE applies a plan saved by alder plan --output instead of an input: its\n" +
			"changes, planned as they are written, shown, confirmed and applied with the\n" +
			"baselines of that plan. It is refused before connecting (exit 3) when it was\n" +
			"made against another host:port or binding as someone else, including for\n" +
			"configuration (--config-bind-dn, or its absence), refused (exit 3) when a\n" +
			"modification in it does not expect what it changes, and refused whole (exit 4)\n" +
			"when any of its changes no longer holds. The file is the whole input: nothing\n" +
			"binds its changes but who could write it.\n\n" +
			"A --plan that changes passwords holds none: give one per password change,\n" +
			"in plan order, with --new-password-file FILE or --new-password-stdin, one\n" +
			"per line, or type each twice at the terminal. Never from the environment.\n" +
			"A wrong count is refused before the directory is read (7).\n\n" +
			"That is what a signature is for. A --plan file may be signed (alder sign);\n" +
			"--trusted-keys PATH, repeatable, applies it only if it carries a valid\n" +
			"signature by one of those public keys, and refuses an unsigned plan or one\n" +
			"signed by another key (3), and one by a named key that does not match the\n" +
			"plan (8). Without --trusted-keys no key is at hand to check against: a\n" +
			"signed plan is applied with its signature unchecked (only a malformed\n" +
			"signature is refused, 8), and an unsigned one as before. --min-signers N\n" +
			"asks for valid signatures by N distinct trusted keys, and refuses fewer (3).\n\n" +
			"Exit status: 0 applied (or nothing to apply), 3 some change cannot be applied\n" +
			"as written, or the plan is not signed by a trusted key, 4 the plan went\n" +
			"stale, 5 not confirmed, 6 stopped partway, 7 usage, 8 failure or a\n" +
			"signature that does not match.",
		Args: argsBetween(0, 1, "at most one LDIF file, or - for standard input"),
	}, func(ctx context.Context, args []string) error {
		return runApply(ctx, env, &conn, o, cmd.Flags(), args)
	})
	conn.registerAPI(cmd)
	conn.registerDirectory(cmd)
	o.register(cmd)
	f := cmd.Flags()
	f.BoolVar(&o.yes, "yes", false, "apply without asking; required when no terminal can be asked")
	f.BoolVar(&o.allowDeletes, "allow-deletes", false, "with --yes, permit a plan that deletes entries")
	f.StringVar(&o.recoveryOut, "recovery-out", "", "write a recovery bundle for the changes that were applied to this file")
	f.BoolVar(&o.force, "force", false, "replace --recovery-out if it already exists")
	f.BoolVar(&o.allowOriginMismatch, "allow-origin-mismatch", false,
		"apply a --recovery bundle made against a directory that announces itself differently")
	f.StringVar(&o.plan, "plan", "", "apply this saved plan (from alder plan --output) instead of planning an input")
	f.StringArrayVar(&o.trusted, "trusted-keys", nil,
		"with --plan, apply it only if signed by one of these public keys: a PEM file, a file of several, or a directory of .pem files; repeatable")
	f.IntVar(&o.minSigners, "min-signers", 0,
		"with --plan and --trusted-keys, apply it only if signed by at least this many distinct trusted keys")
	f.StringVar(&o.newPasswordFile, "new-password-file", "",
		"with --plan, read the passwords of its password changes from this file, one per line in plan order")
	f.BoolVar(&o.newPasswordStdin, "new-password-stdin", false,
		"with --plan, read the passwords of its password changes from standard input, one per line in plan order")
	envflags.Exclude(f, "yes", "allow-deletes", "recovery-out", "force", "allow-origin-mismatch", "plan", "trusted-keys", "min-signers",
		"new-password-file", "new-password-stdin")
	return cmd
}

// planInput is what a plan was asked for, and the client's own copy of each
// exact change.
type planInput struct {
	request    apiclient.PlanRequest
	ldif       *string
	mode       apiclient.PlanLdifMode
	staged     []apiclient.ChangeRequest
	readsStdin bool
	// bundle is a recovery bundle as read, turned into changes once there is
	// a server to ask.
	bundle     []byte
	inspection *apiclient.RecoveryInspection
	// pkg is a change package as read. It becomes changes only after the
	// directory has been asked what its intent means here.
	pkg          []byte
	schemaTarget string
	validation   *apiclient.PackageValidation
	// kind and digest are what a saved plan records about the input:
	// ldif or changes, and the SHA-256 of what was read.
	kind   string
	digest string
}

// saved is what a saved plan records about this input.
func (in *planInput) saved() *savedPlanInput {
	s := &savedPlanInput{Kind: in.kind, Digest: in.digest}
	if in.kind == "ldif" {
		s.Mode = string(in.mode)
	}
	return s
}

func inputDigest(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func (o planOptions) input(env *Env, flags *pflag.FlagSet, args []string) (*planInput, error) {
	hasLDIF := len(args) == 1
	if o.pkg != "" {
		if hasLDIF || o.changes != "" || o.recovery != "" {
			return nil, usagef("--package is the input: give no LDIF document, no --changes and no --recovery with it")
		}
		if flags.Changed("mode") {
			return nil, usagef("--mode says how to read LDIF; a package holds exact changes and schema intent")
		}
		return &planInput{mode: apiclient.PlanLdifModeChanges, readsStdin: o.pkg == "-", schemaTarget: o.schemaTarget}, nil
	}
	if flags.Changed("schema-target") {
		return nil, usagef("--schema-target describes where a package's schema changes go, so it needs --package")
	}
	if o.recovery != "" {
		if hasLDIF || o.changes != "" {
			return nil, usagef("--recovery is the input: give no LDIF document and no --changes with it")
		}
		if flags.Changed("mode") {
			return nil, usagef("--mode says how to read LDIF; a recovery bundle holds exact change requests")
		}
		return &planInput{mode: apiclient.PlanLdifModeChanges, readsStdin: o.recovery == "-"}, nil
	}
	if hasLDIF == (o.changes != "") {
		if !hasLDIF && flags.Lookup("plan") != nil && flags.Lookup("package") != nil {
			// apply takes two more inputs, handled before this point.
			return nil, usagef("give one input: an LDIF document, --changes, --recovery, a saved plan (--plan) or a package (--package)")
		}
		return nil, usagef("give an LDIF document or --changes, and only one of them")
	}
	if o.changes != "" && flags.Changed("mode") {
		return nil, usagef("--mode says how to read LDIF; --changes are already exact change requests")
	}
	mode := apiclient.PlanLdifMode(o.mode)
	if mode != apiclient.PlanLdifModeChanges && mode != apiclient.PlanLdifModeDesired {
		return nil, usagef("--mode must be changes or desired, not %q", o.mode)
	}
	in := &planInput{mode: mode, readsStdin: (hasLDIF && args[0] == "-") || o.changes == "-"}
	return in, nil
}

// load reads the input. It is separate from input so a command can refuse its
// command line before it touches standard input.
func (in *planInput) load(env *Env, o planOptions, args []string) error {
	if o.pkg != "" {
		document, err := readPackage(env, o.pkg)
		if err != nil {
			return err
		}
		in.pkg = document
		return nil
	}
	if o.recovery != "" {
		data, _, err := env.readInput(o.recovery, "the recovery bundle", maxRequestBytes)
		if err != nil {
			return err
		}
		in.bundle = data
		return nil
	}
	if len(args) == 1 {
		data, _, err := env.readInput(args[0], "the LDIF document", maxLDIFBytes)
		if err != nil {
			return err
		}
		text := string(data)
		in.kind, in.digest = "ldif", inputDigest(data)
		in.ldif = &text
		in.request = apiclient.PlanRequest{Ldif: &text, Mode: &in.mode, Reconcile: ptr(false)}
		return nil
	}
	data, name, err := env.readInput(o.changes, "the change requests", maxRequestBytes)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	// A field the client does not know is refused, not dropped: a change with
	// part of it silently ignored is a different change.
	dec.DisallowUnknownFields()
	var changes []apiclient.ChangeRequest
	if err := dec.Decode(&changes); err != nil {
		return malformedf("changes_invalid", "%s is not a JSON array of change requests: %v", name, err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return malformedf("changes_invalid", "%s holds more than one JSON document", name)
	}
	if len(changes) == 0 {
		return malformedf("changes_invalid", "%s holds no change requests", name)
	}
	in.staged = changes
	in.kind, in.digest = "changes", inputDigest(data)
	in.request = apiclient.PlanRequest{Changes: &changes, Reconcile: ptr(false)}
	return nil
}

// resolve turns a recovery bundle into the changes to plan. It reports false
// when the bundle has nothing that can be compensated, after saying so.
func (in *planInput) resolve(ctx context.Context, r *remote, w io.Writer) (bool, error) {
	if in.pkg != nil {
		return in.resolvePackage(ctx, r, w)
	}
	if in.bundle == nil {
		return true, nil
	}
	inspection, err := inspectRecovery(ctx, r, in.bundle)
	if err != nil {
		return false, err
	}
	in.inspection = &inspection
	renderRecovery(w, inspection)
	if len(inspection.Changes) == 0 {
		writeln(w, "Nothing in this bundle can be compensated.")
		return false, nil
	}
	changes := inspection.Changes
	in.staged = changes
	in.request = apiclient.PlanRequest{Changes: &changes, Reconcile: ptr(false)}
	return true, nil
}

// resolvePackage asks the directory what the package means here, then plans
// exactly the changes it says are ready.
//
// This is the whole of promotion on the command line: the package is not
// rewritten and nothing from another environment is replayed. What is planned
// is what this target's validation prepared, and the plan is made here.
func (in *planInput) resolvePackage(ctx context.Context, r *remote, w io.Writer) (bool, error) {
	validation, _, err := validatePackage(ctx, r, in.pkg, in.schemaTarget)
	if err != nil {
		return false, err
	}
	in.validation = &validation
	renderPackageValidation(w, validation, true)
	changes := readyChanges(validation)
	if len(changes) == 0 {
		writeln(w, "Nothing in this package is ready to apply here.")
		return false, nil
	}
	in.staged = changes
	in.request = apiclient.PlanRequest{Changes: &changes, Reconcile: ptr(false)}
	return true, nil
}

func runPlan(ctx context.Context, env *Env, conn *connection, o planOptions, flags *pflag.FlagSet, args []string) (err error) {
	defer func() { err = asJSON(env, o.json, err) }()
	in, err := o.input(env, flags, args)
	if err != nil {
		return err
	}
	switch {
	case o.out == "-":
		return usagef("--output needs a file: standard output carries the plan")
	case o.force && o.out == "":
		return usagef("--force replaces the --output file, and none was given")
	case o.out != "" && (o.recovery != "" || o.pkg != ""):
		// A bundle is itself a file of exact changes with expectations, and a
		// package is validated where it lands: neither is made safer by a
		// second file.
		return usagef("--output saves the plan of an LDIF document or of --changes; apply a --recovery bundle or a --package as it is")
	}
	if err := refuseExisting(o.out, o.force); err != nil {
		return err
	}
	if err := conn.check(in.readsStdin); err != nil {
		return err
	}
	if err := in.load(env, o, args); err != nil {
		return err
	}

	ctx, cancel := conn.bound(ctx)
	defer cancel()
	r, err := conn.open(ctx, env)
	if err != nil {
		return err
	}
	defer r.close()

	header := env.Stdout
	if o.json {
		header = env.Stderr
	}
	proceed, err := in.resolve(ctx, r, header)
	if err != nil {
		return err
	}
	if !proceed {
		if o.json {
			empty, _ := json.Marshal(apiclient.Plan{Items: []apiclient.PlanItem{}})
			if err := writeDocument(env.Stdout, empty); err != nil {
				return failf("output", "cannot write to standard output: %v", err)
			}
		}
		return nil
	}

	p, raw, err := requestPlan(ctx, r, in.request)
	if err != nil {
		return err
	}
	// A plan with a change that cannot be applied as written is shown and not
	// saved. With --json it is saved before the plan is written, so that a
	// failure to save is the one document on standard output.
	saving := o.out != "" && blocked(p) == 0
	if saving && o.json {
		if err := saveInputPlan(ctx, env, r, in, conn, p, o.out, o.force); err != nil {
			return err
		}
	}
	if o.json {
		if err := writeDocument(env.Stdout, raw); err != nil {
			return failf("output", "cannot write to standard output: %v", err)
		}
	} else {
		renderPlan(env.Stdout, p, !o.summary)
	}
	switch {
	case saving && !o.json:
		if err := saveInputPlan(ctx, env, r, in, conn, p, o.out, o.force); err != nil {
			return err
		}
	case o.out != "" && !saving:
		writef(env.Stderr, "alder: the plan was not saved to %s: a change that cannot be applied as written is never saved\n",
			safe(o.out))
	}
	return planExit(env, p, o.detailedExitcode)
}

func requestPlan(ctx context.Context, r *remote, req apiclient.PlanRequest) (apiclient.Plan, []byte, error) {
	res, err := r.api.PlanChangesWithResponse(ctx, req)
	if err != nil {
		return apiclient.Plan{}, nil, transportFailure(ctx, "planning", err)
	}
	if res.StatusCode() != http.StatusOK {
		return apiclient.Plan{}, nil, r.refusal(ctx, "planning", res.HTTPResponse, res.Body)
	}
	if res.JSON200 == nil {
		return apiclient.Plan{}, nil, failf("unexpected_response", "Alder answered the plan request with something that is not a plan")
	}
	return *res.JSON200, res.Body, nil
}

func blocked(p apiclient.Plan) int {
	n := p.Counts.Conflict
	if p.Counts.Invalid != nil {
		n += *p.Counts.Invalid
	}
	return n
}

func applicable(p apiclient.Plan) int {
	c := p.Counts
	return c.Add + c.Modify + c.Delete + c.Rename + c.SetPassword
}

// applyEnvelope is apply's JSON: the plan that was reviewed, and what applying
// it did or why it did not.
type applyEnvelope struct {
	// Environment and Host are set by alder project apply only, for the same
	// reason project plan prints them: two environments' plans read alike.
	Environment string        `json:"environment,omitempty"`
	Host        string        `json:"host,omitempty"`
	Rebase      *rebaseReport `json:"rebase,omitempty"`
	// Signature is what a signed --plan's signature amounted to, in the shape
	// alder verify --json prints. Absent for an unsigned plan nobody asked to
	// be signed.
	Signature *verifyEnvelope `json:"signature,omitempty"`
	Plan      json.RawMessage `json:"plan,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     json.RawMessage `json:"error,omitempty"`
	// RecoveryFile is where the recovery bundle was written, when it was.
	RecoveryFile string `json:"recoveryFile,omitempty"`
}

func runApply(ctx context.Context, env *Env, conn *connection, o planOptions, flags *pflag.FlagSet, args []string) (err error) {
	var envelope applyEnvelope
	defer func() {
		if !o.json {
			return
		}
		var exit *ExitError
		if errors.As(err, &exit) && (len(exit.Server) > 0 || exit.Local != "") {
			envelope.Error = exit.document()
		}
		doc, _ := json.Marshal(envelope)
		_ = writeDocument(env.Stdout, doc)
	}()

	if o.plan != "" {
		return applySavedInput(ctx, env, conn, o, flags, args, &envelope)
	}
	if len(o.trusted) > 0 || o.minSigners != 0 {
		return usagef("--trusted-keys and --min-signers are about a --plan file, and none was given")
	}
	if o.newPasswordFile != "" || o.newPasswordStdin {
		return usagef("--new-password-file and --new-password-stdin supply the passwords of a --plan file, and none was given")
	}
	in, err := o.input(env, flags, args)
	if err != nil {
		return err
	}
	switch {
	case o.recoveryOut == "-":
		return usagef("--recovery-out needs a file: standard output carries the plan and the result")
	case o.force && o.recoveryOut == "":
		return usagef("--force replaces the --recovery-out file, and none was given")
	case o.allowOriginMismatch && o.recovery == "":
		return usagef("--allow-origin-mismatch is about a --recovery bundle, and none was given")
	}
	if err := refuseExisting(o.recoveryOut, o.force); err != nil {
		return err
	}
	if err := conn.check(in.readsStdin); err != nil {
		return err
	}
	// A person can only be asked where standard input is theirs to answer on.
	canAsk := !in.readsStdin && !conn.bindPasswordStdin && env.Interactive()
	if err := in.load(env, o, args); err != nil {
		return err
	}

	ctx, cancel := conn.bound(ctx)
	defer cancel()
	r, err := conn.open(ctx, env)
	if err != nil {
		return err
	}
	defer r.close()

	// An exact change is applied from the client's own copy, because a plan
	// withholds sensitive values from its response. For LDIF that copy is the
	// document as Alder parses it -- by the same reader the plan uses, record for
	// record -- so no LDIF is interpreted here. A desired-state document is read
	// the same way, for the values its plan withholds (see withSecretsFrom).
	if in.ldif != nil {
		parsed, parseErr := r.api.ParseLdifWithResponse(ctx, apiclient.ImportRequest{Ldif: *in.ldif, Reconcile: ptr(false)})
		if parseErr != nil {
			return transportFailure(ctx, "reading the LDIF", parseErr)
		}
		if parsed.StatusCode() != http.StatusOK {
			return r.refusal(ctx, "reading the LDIF", parsed.HTTPResponse, parsed.Body)
		}
		if parsed.JSON200 == nil || parsed.JSON200.Requests == nil {
			return failf("unexpected_response", "Alder returned no change requests for the LDIF")
		}
		in.staged = *parsed.JSON200.Requests
	}

	out := env.Stdout
	if o.json {
		out = env.Stderr
	}
	proceed, err := in.resolve(ctx, r, out)
	if err != nil {
		return err
	}
	if !proceed {
		return nil
	}
	if in.inspection != nil && !in.inspection.OriginMatches && !o.allowOriginMismatch {
		return &ExitError{Code: ExitNotConfirmed, Local: "origin_mismatch",
			Message: "not applied: the bundle was made against a directory that announces itself differently. " +
				"If this is the directory you mean to recover, pass --allow-origin-mismatch."}
	}

	p, raw, err := requestPlan(ctx, r, in.request)
	if err != nil {
		return err
	}
	return applyReviewed(ctx, env, r, p, raw, in.staged, applySettings{
		target:       conn.label(),
		summary:      o.summary,
		yes:          o.yes,
		allowDeletes: o.allowDeletes,
		recoveryOut:  o.recoveryOut,
		force:        o.force,
		canAsk:       canAsk,
		review:       "Review with alder plan, then run apply with --yes.",
	}, out, &envelope)
}

// applySettings is how a reviewed plan is to be applied: what the confirmation
// calls the directory, and the answers the command line gave in advance.
type applySettings struct {
	// target names the directory in the question, as a person would want to
	// read it before saying yes.
	target       string
	summary      bool
	yes          bool
	allowDeletes bool
	recoveryOut  string
	force        bool
	// canAsk is whether a person can be asked: standard input is a terminal
	// and nothing else reads it. Without it, and without --yes, a plan with
	// something to apply is refused; one with nothing to apply is not.
	canAsk bool
	// review ends that refusal: how to review before giving --yes.
	review string
}

// applyReviewed shows a plan, asks, and applies exactly that plan with the
// baselines it issued. It is the one apply path the client has: alder apply
// and alder project apply both end here, so the confirmation rules, the
// refusal of a plan with conflicts, the recovery bundle and the account of a
// run that stopped partway cannot differ between them.
func applyReviewed(ctx context.Context, env *Env, r *remote, p apiclient.Plan, raw []byte,
	staged []apiclient.ChangeRequest, o applySettings, out io.Writer, envelope *applyEnvelope) error {
	envelope.Plan = compactJSON(raw)
	renderPlan(out, p, !o.summary)

	if n := blocked(p); n > 0 {
		return &ExitError{Code: ExitNotApplicable, Local: "plan_not_applicable",
			Message: fmt.Sprintf("not applied: %s applied as written, so nothing was written", plural(n, "change cannot be", "changes cannot be"))}
	}
	for _, item := range p.Items {
		if item.PasswordSuppliedAtApply != nil && *item.PasswordSuppliedAtApply {
			return &ExitError{Code: ExitNotApplicable, Local: "password_missing",
				Message: fmt.Sprintf("not applied: the password change of %s carries no password. "+
					"Give newPassword, or save the plan with alder plan --output and apply it with alder apply --plan.", safe(item.Dn))}
		}
	}
	if applicable(p) == 0 {
		writeln(out, "Nothing to apply: the directory already matches.")
		return nil
	}
	if r.readOnly {
		// Found before the question, so nobody says yes to a plan this
		// server will refuse.
		return &ExitError{Code: ExitFailed, Local: "read_only",
			Message: fmt.Sprintf("not applied: the Alder server at %s is running read-only (alder serve --read-only) "+
				"and writes nothing, so nothing was written. Apply through a server started without it.", safe(r.base))}
	}
	deletes := p.Counts.Delete
	if !o.yes && !o.canAsk {
		return &ExitError{Code: ExitNotConfirmed, Local: "confirmation_required",
			Message: "not applied: there is no terminal to ask for confirmation, and --yes was not given. " + o.review}
	}
	if o.yes {
		if deletes > 0 && !o.allowDeletes {
			return &ExitError{Code: ExitNotConfirmed, Local: "deletes_not_allowed",
				Message: fmt.Sprintf("not applied: the plan deletes %s, and --yes does not permit a deletion without --allow-deletes", plural(deletes, "entry", "entries"))}
		}
	} else {
		question := fmt.Sprintf("Apply %s to %s?", plural(applicable(p), "change", "changes"), o.target)
		if deletes > 0 {
			question = fmt.Sprintf("Apply %s to %s, deleting %s?", plural(applicable(p), "change", "changes"),
				o.target, plural(deletes, "entry", "entries"))
		}
		ok, err := confirm(ctx, env, question)
		if err != nil {
			return err
		}
		if !ok {
			return &ExitError{Code: ExitNotConfirmed, Local: "declined", Message: "not applied: nothing was written"}
		}
	}
	// The last moment at which an interrupt costs nothing: past here the
	// apply is on its way.
	if ctx.Err() != nil {
		return interruptedBeforeApply(ctx)
	}

	changes := changesFromPlan(p, staged)
	body := apiclient.ApplyChangesetJSONRequestBody{Changes: changes}
	if o.recoveryOut != "" {
		body.Recovery = ptr(true)
	}
	res, err := sendApply(ctx, env, func(c context.Context) (*apiclient.ApplyChangesetReply, error) {
		return r.api.ApplyChangesetWithResponse(c, body)
	})
	if err != nil {
		if errors.Is(err, errStoppedWaiting) {
			return failf("outcome_unknown", "stopped waiting for the apply. It had been sent, and Alder carries on "+
				"with it whether or not anyone waits, so some or all of the changes may have been written: "+
				"plan again to see the directory as it is now")
		}
		why := transportFailure(ctx, "applying", err)
		return failf("outcome_unknown", "%s. The request was sent and no answer came back, so some changes may "+
			"have been written: plan again to see the directory as it is now", why.Message)
	}
	if res.StatusCode() != http.StatusOK {
		refused := r.refusal(ctx, "applying the plan", res.HTTPResponse, res.Body)
		if strings.Contains(refused.Message, "a value was withheld") {
			// The documented limit, met: say the way round it where it bites.
			refused.Message += "\n  The plan never carries a secret, and this one could not be taken back from your document. " +
				"Write the change as a changetype: modify record (replace: the attribute) and apply it in the default " +
				"--mode changes (docs/CLI.md, Limitations). Nothing was written."
		}
		return refused
	}
	if res.JSON200 == nil {
		return failf("outcome_unknown", "Alder's answer to the apply is not a result; plan again to see the directory as it is now")
	}
	envelope.Result = compactJSON(res.Body)
	result := *res.JSON200
	renderApplyResult(out, result, len(changes))
	// Set when the bundle could not be written. It is reported last, because
	// which exit status it goes with depends on whether the apply stopped.
	var bundleFailed string
	if o.recoveryOut != "" {
		// Written before the exit status is decided, so a run that stopped
		// partway still leaves the bundle for what it did apply.
		if result.AppliedCount == 0 {
			writef(env.Stderr, "alder: no recovery bundle was written: nothing was applied\n")
		} else if werr := writeRecoveryBundle(o.recoveryOut, o.force, res.Body); werr != nil {
			var exit *ExitError
			message := werr.Error()
			if errors.As(werr, &exit) {
				message = exit.Message
			}
			bundleFailed = message
		} else {
			envelope.RecoveryFile = o.recoveryOut
			writef(env.Stderr, "alder: recovery bundle for %s written to %s\n",
				plural(result.AppliedCount, "applied change", "applied changes"), safe(o.recoveryOut))
		}
	}
	if result.FailedIndex == nil {
		if bundleFailed != "" {
			return failf("recovery_not_written", "%s applied, but the recovery bundle was not written: %s",
				plural(result.AppliedCount, "change was", "changes were"), bundleFailed)
		}
		return nil
	}
	failed := *result.FailedIndex
	why, dnText := "", ""
	if failed >= 0 && failed < len(result.Outcomes) {
		dnText = result.Outcomes[failed].Dn
		if e := result.Outcomes[failed].Error; e != nil {
			why = fmt.Sprintf(" [%s] %s", e.Error, e.Message)
		}
	}
	if result.AppliedCount > 0 {
		// A partial apply stays 6 when its bundle could not be written as
		// well. It was 8, the status a script reads as "refused", for a run
		// that had changed the directory -- and that the directory has
		// changed is the one thing a script switching on the status must not
		// miss. The bundle's failure is in the message.
		message := fmt.Sprintf("stopped at change %d (%s) after applying %d of %d:%s. The first %d are in the directory",
			failed+1, safe(dnText), result.AppliedCount, len(changes), safe(why), result.AppliedCount)
		if bundleFailed != "" {
			message += ", and the recovery bundle for them was not written: " + bundleFailed
		}
		return &ExitError{Code: ExitPartial, Local: "partially_applied", Message: message}
	}
	return &ExitError{Code: ExitFailed, Local: "apply_refused",
		Message: fmt.Sprintf("change %d (%s) was refused and nothing was written:%s", failed+1, safe(dnText), safe(why))}
}

// errStoppedWaiting is a second interrupt while an apply was in flight.
var errStoppedWaiting = errors.New("stopped waiting for the apply")

// sendApply sends an apply and waits for its answer, through one interrupt.
//
// Once the request is sent, Alder carries the apply through whether or not
// the client is still there: the server does not learn of a disconnect (see
// "Interrupting and timeouts" in docs/CLI.md). Abandoning the request on
// Ctrl+C would leave the person with "some changes may have been written"
// when the answer was a moment away. So the first Ctrl+C or SIGTERM only says
// that the command is waiting for the answer, which is then reported exactly;
// a second one stops waiting, and the outcome is reported as unknown.
// --timeout still bounds the wait.
func sendApply[T any](ctx context.Context, env *Env, send func(context.Context) (T, error)) (T, error) {
	reqCtx := context.WithoutCancel(ctx)
	var cancel context.CancelFunc
	if deadline, ok := ctx.Deadline(); ok {
		reqCtx, cancel = context.WithDeadline(reqCtx, deadline)
	} else {
		reqCtx, cancel = context.WithCancel(reqCtx)
	}
	defer cancel()

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, interruptSignals...)
	defer signal.Stop(signals)

	type answer struct {
		res T
		err error
	}
	done := make(chan answer, 1)
	go func() {
		res, err := send(reqCtx)
		done <- answer{res, err}
	}()
	interrupted := ctx.Done()
	told, seen := false, 0
	tell := func() {
		if !told {
			told = true
			writef(env.Stderr, "alder: the apply was already sent; waiting for Alder's answer so that what was "+
				"written can be reported. Press Ctrl+C again to stop waiting.\n")
		}
	}
	for {
		select {
		case a := <-done:
			return a.res, a.err
		case <-interrupted:
			interrupted = nil
			if errors.Is(ctx.Err(), context.Canceled) {
				tell()
			}
		case <-signals:
			// The interrupt that cancelled ctx arrives here as well, so
			// the second one is the one that stops the wait.
			seen++
			tell()
			if seen >= 2 {
				cancel()
				a := <-done
				if a.err != nil {
					var zero T
					return zero, errStoppedWaiting
				}
				return a.res, nil
			}
		}
	}
}

// changesFromPlan is what applying a reviewed plan sends. It is the web
// interface's rule (web/src/lib/plan.ts), and must stay the same rule:
//
// Items that apply nothing are dropped. An exact change is sent from the
// client's own copy, because the plan withholds sensitive values; a
// desired-state change may have been rewritten by the planner, so the plan's
// record is sent. Each carries the baseline the plan issued, which binds the
// operation and the directory state it was planned against.
func changesFromPlan(p apiclient.Plan, staged []apiclient.ChangeRequest) []apiclient.ChangeRequest {
	out := []apiclient.ChangeRequest{}
	for _, item := range p.Items {
		if item.Record == nil || item.Baseline == nil {
			continue
		}
		exact := item.Intent == nil || *item.Intent != apiclient.PlanIntentDesired
		var change apiclient.ChangeRequest
		if exact && item.Index >= 0 && item.Index < len(staged) {
			change = staged[item.Index]
		} else {
			change = *item.Record
			if item.Index >= 0 && item.Index < len(staged) {
				change = withSecretsFrom(change, staged[item.Index])
			}
		}
		baseline := *item.Baseline
		change.Baseline = &baseline
		out = append(out, change)
	}
	return out
}

// withSecretsFrom gives a planned desired-state record back the values the
// plan withheld. The plan never carries a sensitive value, so the record it
// derived from a desired-state record that sets a password holds only the
// value's size, which the server refuses to write. The person's own record,
// which this client read and still holds, has the value: each attribute whose
// planned values are all withheld takes that record's values for it, when it
// has as many. Anything else is left as planned, and the server's refusal
// says what is missing.
func withSecretsFrom(planned, own apiclient.ChangeRequest) apiclient.ChangeRequest {
	if own.Attributes == nil {
		return planned
	}
	source := func(name string) []apiclient.AttributeValue {
		for _, a := range *own.Attributes {
			if strings.EqualFold(a.Name, name) {
				return a.Values
			}
		}
		return nil
	}
	fill := func(name string, values []apiclient.AttributeValue) []apiclient.AttributeValue {
		if len(values) == 0 || !allFunc(values, isWithheld) {
			return values
		}
		from := source(name)
		if len(from) != len(values) || slices.ContainsFunc(from, isWithheld) {
			return values
		}
		return slices.Clone(from)
	}
	if planned.Mods != nil {
		mods := slices.Clone(*planned.Mods)
		for i, m := range mods {
			if m.Values != nil {
				v := fill(m.Name, *m.Values)
				mods[i].Values = &v
			}
		}
		planned.Mods = &mods
	}
	if planned.Attributes != nil {
		attrs := slices.Clone(*planned.Attributes)
		for i, a := range attrs {
			attrs[i].Values = fill(a.Name, a.Values)
		}
		planned.Attributes = &attrs
	}
	return planned
}

func isWithheld(v apiclient.AttributeValue) bool { return v.Text == nil && v.Base64 == nil }

func allFunc[T any](s []T, f func(T) bool) bool {
	for _, x := range s {
		if !f(x) {
			return false
		}
	}
	return true
}

// confirm asks a yes-or-no question on standard error. Anything but yes is no,
// including end of input.
//
// The answer is read on a goroutine of its own, as the password is (see
// askTerminal): a read from a terminal does not return when a signal arrives,
// and the client catches Ctrl+C to cancel the command's context, so a read
// in the foreground would sit through Ctrl+C and take whatever was typed
// next as the answer. Ctrl+C (or SIGTERM) at the question returns at once, as
// a refusal that says nothing was written; the goroutine is left blocked on a
// read that the exiting process abandons.
func confirm(ctx context.Context, env *Env, question string) (bool, error) {
	writef(env.Stderr, "%s [y/N] ", question)
	if claimed := env.claimStdin("the confirmation") == nil; !claimed {
		// Standard input carries something else, so there is no answer to
		// read: that is a no, as end of input is.
		writeln(env.Stderr)
		return false, nil
	}
	type answer struct {
		line string
		err  error
	}
	done := make(chan answer, 1)
	go func() {
		line, err := bufio.NewReader(env.Stdin).ReadString('\n')
		done <- answer{line, err}
	}()
	select {
	case a := <-done:
		if a.err != nil && a.line == "" {
			writeln(env.Stderr)
			return false, nil
		}
		switch strings.ToLower(strings.TrimSpace(a.line)) {
		case "y", "yes":
			// Ctrl+C and Enter can arrive together; the interrupt wins.
			if ctx.Err() != nil {
				return false, interruptedBeforeApply(ctx)
			}
			return true, nil
		}
		return false, nil
	case <-ctx.Done():
		writeln(env.Stderr)
		return false, interruptedBeforeApply(ctx)
	}
}

// interruptedBeforeApply is a command stopped before its apply was sent: by
// Ctrl+C or SIGTERM at the question, or by --timeout while it was open.
// Nothing was written, which is what exit 5 says.
func interruptedBeforeApply(ctx context.Context) *ExitError {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return &ExitError{Code: ExitNotConfirmed, Local: "timeout",
			Message: "not applied: --timeout elapsed before the apply was confirmed, so nothing was written"}
	}
	return &ExitError{Code: ExitNotConfirmed, Local: "interrupted",
		Message: "not applied: interrupted before the apply was sent, so nothing was written"}
}

func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}
