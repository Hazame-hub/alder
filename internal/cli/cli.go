// Package cli is the command-line client in the alder binary: snapshot, diff,
// plan, apply and version.
//
// It is a client of Alder's HTTP API and nothing else. A command that reads or
// writes a directory opens a session on a running Alder the way the connection
// screen does, calls the endpoints the web interface calls, and closes the
// session when it is done; comparing two snapshots needs no session at all. It
// has no LDAP code: it parses no LDIF, compares no values, derives no change and
// writes to no directory. Those have one implementation, on the server, and the
// web interface and this client both ask it.
//
// What the client adds is what a terminal needs and a browser does not: reading
// files and standard input, writing files atomically, exit codes a script can
// branch on, and a stricter safety policy -- asking before a write, requiring
// --allow-deletes before --yes deletes, and refusing a plan that already holds a
// conflict. That policy decides whether a request is sent, never what it does. JSON output is the server's own
// response, passed through, so a script reads exactly what the web interface
// reads.
package cli

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"
	"syscall"

	"github.com/spf13/cobra"

	"github.com/hazame-hub/alder/internal/envflags"
)

// Exit codes. They are part of the 1.x compatibility promise for the client
// commands, and a script is expected to switch on them.
const (
	// ExitOK: the command did what it was asked. For diff, the comparison was
	// complete and found no difference.
	ExitOK = 0
	// ExitDifferences: diff completed and found differences.
	ExitDifferences = 1
	// ExitIncomplete: diff could not see everything, so what it reports is not
	// the whole answer. It wins over ExitDifferences.
	ExitIncomplete = 2
	// ExitPending: with --detailed-exitcode, the plan has changes to make.
	// The same number as ExitIncomplete, kept apart because it means
	// something else: plan follows terraform plan -detailed-exitcode, where
	// 2 is "changes pending", as diff follows diff(1).
	ExitPending = 2
	// ExitNotApplicable: the plan holds a change that cannot be applied as
	// written (a conflict or a schema violation), or a selected difference
	// offers no change. Nothing was written.
	ExitNotApplicable = 3
	// ExitStale: the directory, or the operation sent, no longer matches the
	// plan that was reviewed (plan_stale, plan_mismatch). Nothing was written.
	ExitStale = 4
	// ExitNotConfirmed: the apply was declined, or needed a confirmation that
	// was not given. Nothing was written.
	ExitNotConfirmed = 5
	// ExitPartial: an apply stopped after writing some of its changes.
	ExitPartial = 6
	// ExitUsage: the command line was wrong. Nothing was sent.
	ExitUsage = 7
	// ExitFailed: anything else -- Alder or the directory refused, could not be
	// reached, or a file could not be read or written.
	ExitFailed = 8
)

// ExitError is how a command reports an outcome other than success.
type ExitError struct {
	Code int
	// Message is for a person, printed to standard error. Empty prints nothing,
	// which is how "differences found" is reported.
	Message string
	// Server is the error object Alder returned, verbatim, when the refusal was
	// Alder's own.
	Server json.RawMessage
	// Local is a stable code for a refusal the client made itself.
	Local string
	// Problems are an invalid project's, each in its own words, for the
	// --json document; a person reads them on standard error.
	Problems []problemDoc
	// DocumentMessage, when set, is the --json document's message instead
	// of Message: one that points at lines printed above it means nothing
	// in a document that carries those lines itself.
	DocumentMessage string
}

// problemDoc is one problem with a project as --json reports it.
type problemDoc struct {
	File    string `json:"file,omitempty"`
	Line    int    `json:"line,omitempty"`
	Message string `json:"message"`
}

func (e *ExitError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("exit status %d", e.Code)
}

// document is the JSON a --json command writes to standard output instead of
// its result. Alder's own error object is passed through as it came; a refusal
// the client made itself uses the same two fields, error and message, and says
// where it came from.
func (e *ExitError) document() json.RawMessage {
	if len(e.Server) > 0 {
		return e.Server
	}
	doc, _ := json.Marshal(struct {
		Error    string       `json:"error"`
		Message  string       `json:"message"`
		Origin   string       `json:"origin"`
		Problems []problemDoc `json:"problems,omitempty"`
	}{Error: e.Local, Message: cmp.Or(e.DocumentMessage, e.Message), Origin: "cli", Problems: e.Problems})
	return doc
}

func usagef(format string, a ...any) *ExitError {
	return &ExitError{Code: ExitUsage, Local: "usage", Message: fmt.Sprintf(format, a...)}
}

// malformedf is an input the command was given that does not parse: a file
// that is not the JSON or LDIF it should be. It exits 7, as a wrong command
// line does, and as Alder's own refusal of a malformed input does.
func malformedf(local, format string, a ...any) *ExitError {
	return &ExitError{Code: ExitUsage, Local: local, Message: fmt.Sprintf(format, a...)}
}

func failf(local, format string, a ...any) *ExitError {
	return &ExitError{Code: ExitFailed, Local: local, Message: fmt.Sprintf(format, a...)}
}

// Env is everything a command reads from or writes to outside itself, so a test
// can supply its own.
type Env struct {
	Stdin  io.Reader
	Stdout io.Writer
	Stderr io.Writer
	// Getenv reads the environment.
	Getenv func(string) (string, bool)
	// Interactive reports whether standard input is a terminal a person can
	// answer a question at.
	Interactive func() bool
	// StdoutIsTerminal reports whether standard output is a terminal, where a
	// document written without --output would scroll past a person. Nil is
	// not a terminal.
	StdoutIsTerminal func() bool
	// ReadPassword asks for a password at the terminal, showing prompt and
	// not echoing the answer. It is called only when Interactive is true and
	// standard input is not claimed for anything else. Nil never asks.
	ReadPassword func(ctx context.Context, prompt string) (string, error)
	// Version is this client's version.
	Version string

	// stdinOwner is what standard input has been given to. It can be read once.
	stdinOwner string
}

// OSEnv is the process's own environment.
func OSEnv(version string) *Env {
	return &Env{
		Stdin:            os.Stdin,
		Stdout:           os.Stdout,
		Stderr:           os.Stderr,
		Getenv:           os.LookupEnv,
		Interactive:      stdinIsTerminal,
		StdoutIsTerminal: stdoutIsTerminal,
		ReadPassword: func(ctx context.Context, prompt string) (string, error) {
			return askTerminal(ctx, os.Stdin, os.Stderr, prompt)
		},
		Version: version,
	}
}

// documentOutput is where a command that writes one document writes it when
// --output was not given: standard output when that is a pipe or a file, as
// any Unix filter does. At a terminal --output is still required, since a
// snapshot scrolling past is nobody's intent.
func (e *Env) documentOutput(output string) (string, error) {
	if output != "" {
		return output, nil
	}
	if e.StdoutIsTerminal != nil && e.StdoutIsTerminal() {
		return "", usagef("--output is required at a terminal: a file to write, or - for standard output. " +
			"Without --output, the document goes to standard output when that is a pipe or a file")
	}
	return "-", nil
}

// claimStdin gives standard input to one purpose, and refuses a second.
func (e *Env) claimStdin(purpose string) error {
	if e.stdinOwner != "" {
		return usagef("standard input is already used for %s, so it cannot also be used for %s",
			e.stdinOwner, purpose)
	}
	e.stdinOwner = purpose
	return nil
}

// Commands are the client commands, for the root command to add.
func Commands(env *Env) []*cobra.Command {
	return []*cobra.Command{
		snapshotCmd(env),
		getCmd(env),
		searchCmd(env),
		diffCmd(env),
		packageCmd(env),
		projectCmd(env),
		preflightCmd(env),
		keyCmd(env),
		signCmd(env),
		verifyCmd(env),
		replicationCmd(env),
		indexesCmd(env),
		planCmd(env),
		applyCmd(env),
		versionCmd(env),
	}
}

// Execute runs root with args and returns the process exit code, having printed
// whatever a failure has to say to standard error.
//
// Errors that are not ExitErrors -- an unknown command, an unknown flag on the
// root, anything else Cobra refuses -- are mistakes on the command line, and
// exit 7 like every other one. They used to exit 1, which a script could not
// tell apart from "diff found differences". A command that fails for another
// reason returns an ExitError saying so.
//
// A panic is recovered and exits 8. Left alone, the Go runtime exits 2 -- which
// is "changes pending" from plan --detailed-exitcode, and a crash must never
// read as an answer.
func Execute(ctx context.Context, root *cobra.Command, env *Env, args []string) (code int) {
	defer func() {
		if r := recover(); r != nil {
			writef(env.Stderr, "alder: internal error: %v\n%s", r, debug.Stack())
			code = ExitFailed
		}
	}()
	refuseUnknownSubcommands(root)
	root.SetArgs(args)
	root.SetIn(env.Stdin)
	root.SetOut(env.Stdout)
	root.SetErr(env.Stderr)
	root.SilenceErrors = true
	root.SilenceUsage = true
	err := root.ExecuteContext(ctx)
	if err == nil {
		return ExitOK
	}
	var exit *ExitError
	if errors.As(err, &exit) {
		if exit.Message != "" {
			writef(env.Stderr, "alder: %s\n", safeLines(exit.Message))
		}
		return exit.Code
	}
	// cobra's own errors: an unknown command, an argument count. Under the
	// same "alder:" prefix as every other error, and with cobra's tab before
	// each "Did you mean" suggestion made an indent, which safeLines would
	// otherwise print as a literal \x09.
	writef(env.Stderr, "alder: %s\n", safeLines(strings.ReplaceAll(err.Error(), "\t", "  ")))
	return ExitUsage
}

// refuseUnknownSubcommands makes every command group below the root refuse
// an argument that names none of its subcommands. cobra checks this only at
// the root: under a group with no action of its own, `alder project valdate`
// printed the group's help and exited 0, so a typo in a CI job passed green.
// A group given no argument still prints its help and exits 0.
func refuseUnknownSubcommands(root *cobra.Command) {
	for _, c := range root.Commands() {
		visitGroups(c)
	}
}

func visitGroups(c *cobra.Command) {
	if !c.HasSubCommands() {
		return
	}
	if c.Run == nil && c.RunE == nil {
		c.Args = cobra.ArbitraryArgs
		c.RunE = func(cmd *cobra.Command, args []string) error {
			if len(args) == 0 {
				return cmd.Help()
			}
			msg := fmt.Sprintf("unknown command %q for %q", args[0], cmd.CommandPath())
			if cmd.SuggestionsMinimumDistance <= 0 {
				cmd.SuggestionsMinimumDistance = 2
			}
			if s := cmd.SuggestionsFor(args[0]); len(s) > 0 {
				msg += "\n\nDid you mean this?\n  " + strings.Join(s, "\n  ")
			}
			return usagef("%s\nRun '%s --help' for its commands.", msg, cmd.CommandPath())
		}
	}
	for _, sub := range c.Commands() {
		visitGroups(sub)
	}
}

// command is the shape every client command shares: a usage error for a bad
// flag, the environment read before running, and a context that Ctrl+C cancels.
func command(env *Env, cmd *cobra.Command, run func(ctx context.Context, args []string) error) *cobra.Command {
	cmd.SetFlagErrorFunc(func(_ *cobra.Command, err error) error {
		return usagef("%v", err)
	})
	cmd.PreRunE = func(c *cobra.Command, _ []string) error {
		if err := envflags.Apply(c.Flags(), env.Getenv); err != nil {
			return usagef("%v", err)
		}
		return nil
	}
	cmd.RunE = func(c *cobra.Command, args []string) error {
		ctx, stop := signal.NotifyContext(c.Context(), interruptSignals...)
		defer stop()
		return run(ctx, args)
	}
	return cmd
}

// interruptSignals end a command the way Ctrl+C does: SIGTERM is what a CI
// runner or a container stop sends, and it gets the same orderly end, with
// the session closed and no half-written file.
var interruptSignals = []os.Signal{os.Interrupt, syscall.SIGTERM}

// argsBetween is a positional-argument check that reports a usage error.
func argsBetween(minimum, maximum int, what string) cobra.PositionalArgs {
	return func(_ *cobra.Command, args []string) error {
		if len(args) < minimum || len(args) > maximum {
			return usagef("expected %s, got %s", what, plural(len(args), "argument", "arguments"))
		}
		return nil
	}
}

// writeDocument writes one JSON document and a newline.
func writeDocument(w io.Writer, doc []byte) error {
	for len(doc) > 0 && (doc[len(doc)-1] == '\n' || doc[len(doc)-1] == '\r' || doc[len(doc)-1] == ' ') {
		doc = doc[:len(doc)-1]
	}
	if _, err := w.Write(doc); err != nil {
		return err
	}
	_, err := io.WriteString(w, "\n")
	return err
}

// writef and writeln write text for a person. Human output that cannot be
// written is not worth stopping a command halfway through for; what a script
// depends on -- a JSON document, a snapshot -- is written with writeDocument or
// io.Copy, and checked.
func writef(w io.Writer, format string, a ...any) { _, _ = fmt.Fprintf(w, format, a...) }

func writeln(w io.Writer, a ...any) { _, _ = fmt.Fprintln(w, a...) }
