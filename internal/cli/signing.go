package cli

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/hazame-hub/alder/internal/envflags"
	"github.com/hazame-hub/alder/internal/signing"
)

// Signing, on the machine the person is at.
//
// The private key never leaves here: no flag sends one to a server, no
// response carries one, and the client holds it only for the moment it takes
// to sign. What the server gets is the signed document, and what it does with
// it is verify -- against public keys whoever started it named.
//
// These three commands need no directory and no Alder server. Signing a
// snapshot on a laptop with no network is the ordinary case.

type keyOptions struct {
	out       string
	publicOut string
	force     bool
}

type signOptions struct {
	key    string
	signer string
	output string
	force  bool
	json   bool
}

type verifyOptions struct {
	trusted             []string
	requireSignedLabels bool
	minSigners          int
	json                bool
}

func keyCmd(env *Env) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "key",
		Short: "Make and inspect the keys documents are signed with",
		Long: "A signing key is yours. Alder makes one, writes the private half where you\n" +
			"say and the public half beside it, and never sees either again unless you\n" +
			"pass it back. The server is given public keys only.",
	}
	cmd.AddCommand(keyGenerateCmd(env), keyShowCmd(env))
	return cmd
}

func keyGenerateCmd(env *Env) *cobra.Command {
	var o keyOptions
	cmd := command(env, &cobra.Command{
		Use:   "generate -o FILE",
		Short: "Generate an Ed25519 signing key",
		Long: "Writes a new Ed25519 private key to --output and its public key to\n" +
			"--public-output, which defaults to the private key's path with .pub before\n" +
			"the extension. The private key is written readable by you only.\n\n" +
			"There is no passphrase: protecting the file is your system's job, and a\n" +
			"passphrase Alder invented would be one more secret in one more place.\n\n" +
			"Give the public key to whoever runs the Alder server, for --trusted-keys.\n\n" +
			"Exit status: 0 written, 7 usage error (including a file that exists without\n" +
			"--force), 8 failure.",
		Args: argsBetween(0, 0, "no arguments"),
	}, func(_ context.Context, _ []string) error {
		return runKeyGenerate(env, o)
	})
	f := cmd.Flags()
	f.StringVarP(&o.out, "output", "o", "", "where to write the private key")
	f.StringVar(&o.publicOut, "public-output", "", "where to write the public key (default: the private key's path with .pub)")
	f.BoolVar(&o.force, "force", false, "overwrite existing files")
	// None of these is a connection setting, so none reads ALDER_*: an
	// inherited ALDER_FORCE=true would overwrite a private key nobody asked
	// to replace.
	envflags.Exclude(f, "output", "public-output", "force")
	_ = cmd.MarkFlagRequired("output")
	return cmd
}

func runKeyGenerate(env *Env, o keyOptions) error {
	if strings.TrimSpace(o.out) == "" || o.out == "-" {
		return usagef("--output must be a file: a private key is never written to standard output")
	}
	publicOut := strings.TrimSpace(o.publicOut)
	if publicOut == "" {
		publicOut = publicKeyPath(o.out)
	}
	// Both destinations are checked before either is written, so a refusal
	// leaves nothing half done -- a private key with no public key beside it
	// -- and one path given twice cannot have the public key overwrite the
	// private one.
	if samePath(o.out, publicOut) {
		return usagef("--public-output and --output name the same file; the public key would replace the private one")
	}
	for _, p := range []string{o.out, publicOut} {
		if err := refuseExisting(p, o.force); err != nil {
			return err
		}
	}
	pub, priv, err := signing.GenerateKey()
	if err != nil {
		return failf("key", "cannot generate a key: %v", err)
	}
	privPEM, err := signing.EncodePrivateKey(priv)
	if err != nil {
		return failf("key", "cannot encode the private key: %v", err)
	}
	pubPEM, err := signing.EncodePublicKey(pub)
	if err != nil {
		return failf("key", "cannot encode the public key: %v", err)
	}
	if err := writeFile(o.out, o.force, func(w io.Writer) error {
		_, werr := w.Write(privPEM)
		return werr
	}, func(f *os.File) error { return f.Chmod(0o600) }); err != nil {
		return err
	}
	if err := writeFile(publicOut, o.force, func(w io.Writer) error {
		_, werr := w.Write(pubPEM)
		return werr
	}, nil); err != nil {
		return err
	}
	writef(env.Stderr, "Wrote the private key to %s and the public key to %s.\nKey id: %s\n"+
		"Keep the private key to yourself. Give the public key to whoever starts the Alder\n"+
		"server, as --trusted-keys %s\n", o.out, publicOut, signing.KeyID(pub), publicOut)
	return nil
}

// samePath reports whether two paths name one file, by spelling once cleaned
// and absolute; it does not follow symlinks, which writeFile's own checks
// cover.
func samePath(a, b string) bool {
	absA, errA := filepath.Abs(a)
	absB, errB := filepath.Abs(b)
	return errA == nil && errB == nil && absA == absB
}

// publicKeyPath is where the public key goes when nobody said: signing.pem
// becomes signing.pub.pem.
func publicKeyPath(private string) string {
	if i := strings.LastIndex(private, "."); i > strings.LastIndexAny(private, `/\`) {
		return private[:i] + ".pub" + private[i:]
	}
	return private + ".pub"
}

func keyShowCmd(env *Env) *cobra.Command {
	cmd := command(env, &cobra.Command{
		Use:   "show KEY_FILE",
		Short: "Print the key id of a public key file",
		Long: "Reads a public key file and prints the key id a signature names, so you can\n" +
			"tell which key signed a document without running a server. A private key is\n" +
			"refused: this command is for the half you hand out.\n\n" +
			"Exit status: 0 printed, 7 usage error, 8 the file is not a public key.",
		Args: argsBetween(1, 1, "one public key file"),
	}, func(_ context.Context, args []string) error {
		trusted, err := signing.LoadTrustedKeys([]string{args[0]})
		if err != nil {
			// LoadTrustedKeys speaks of "trusted keys", which key show has
			// nothing to do with: name the file and what is wrong with it.
			reason := strings.TrimPrefix(err.Error(), "trusted key "+strings.TrimSpace(args[0])+": ")
			return failf("key", "%s: %s", safe(args[0]), safe(reason))
		}
		for _, id := range trusted.IDs() {
			writef(env.Stdout, "%s\n", id)
		}
		return nil
	})
	return cmd
}

func signCmd(env *Env) *cobra.Command {
	var o signOptions
	cmd := command(env, &cobra.Command{
		Use:   "sign DOCUMENT_FILE | - --key KEY_FILE [-o FILE]",
		Short: "Sign a snapshot, change package or recovery bundle",
		Long: "Wraps an Alder document in a signed envelope: the document exactly as it\n" +
			"is, and a signature over it made with your key. Nothing inside the document\n" +
			"changes, and its own checksum still means what it meant.\n\n" +
			"Signing needs no server and no directory. The key is read, used and\n" +
			"forgotten; it is never sent anywhere.\n\n" +
			"Signing a document that is already signed adds your signature beside the\n" +
			"one that is there, so two people can sign one document. The signature covers\n" +
			"the document, --signer and the time.\n\n" +
			"-o FILE writes the signed document to a file; -o - (or no -o, when standard\n" +
			"output is a pipe or a file) writes it to standard output. At a terminal, -o is\n" +
			"required.\n\n" +
			"Exit status: 0 signed, 7 usage error, 8 failure (an unreadable key or\n" +
			"document, or a key that has already signed it).",
		Args: argsBetween(1, 1, "one document file, or - for standard input"),
	}, func(_ context.Context, args []string) error {
		return runSign(env, o, args)
	})
	f := cmd.Flags()
	f.StringVar(&o.key, "key", "", "the private key to sign with, in PEM")
	f.StringVar(&o.signer, "signer", "", "a label recorded beside the signature, such as a name or a pipeline")
	f.StringVarP(&o.output, "output", "o", "", "where to write the signed document, or - for standard output")
	f.BoolVar(&o.force, "force", false, "overwrite an existing file")
	f.BoolVar(&o.json, "json", false, "report what was signed as JSON on standard output")
	envflags.Exclude(f, "key", "signer", "output", "force", "json")
	_ = cmd.MarkFlagRequired("key")
	return cmd
}

func runSign(env *Env, o signOptions, args []string) (err error) {
	if o.json && o.output == "" {
		return usagef("--json reports on standard output, so the signed document needs -o FILE")
	}
	output, err := env.documentOutput(o.output)
	if err != nil {
		return err
	}
	o.output = output
	if o.json && o.output == "-" {
		// Both would go to standard output, which carries one document.
		return usagef("--json and --output - both write to standard output; write the signed document to a file")
	}
	defer func() { err = asJSON(env, o.json, err) }()
	data, name, err := env.readInput(args[0], "the document", maxRequestBytes)
	if err != nil {
		return err
	}
	key, err := signing.LoadPrivateKey(o.key)
	if err != nil {
		return failf("key", "%v", err)
	}

	envelope, err := signedEnvelope(bytes.TrimSpace(data), key, o.signer)
	if err != nil {
		return failf("sign", "%s cannot be signed: %v", name, err)
	}
	if err := writeOutput(env, o.output, o.force, func(w io.Writer) error {
		return signing.Encode(w, envelope)
	}); err != nil {
		return err
	}
	last := envelope.Signatures[len(envelope.Signatures)-1]
	writef(env.Stderr, "Signed %s with key %s", name, last.KeyID)
	if last.Signer != "" {
		writef(env.Stderr, " as %s", safe(last.Signer))
	}
	writef(env.Stderr, ".\n%s on the document.\n", plural(len(envelope.Signatures), "signature", "signatures"))
	if !o.json {
		return nil
	}
	return writeJSON(env, signEnvelope{Signed: true, KeyID: last.KeyID, Signer: last.Signer,
		SignedAt: last.SignedAt, Signatures: len(envelope.Signatures)})
}

// signedEnvelope signs a document, or adds a signature to one that is already
// an envelope.
func signedEnvelope(document []byte, key ed25519.PrivateKey, signer string) (*signing.Envelope, error) {
	if signing.IsEnvelope(document) {
		existing, err := signing.Decode(document)
		if err != nil {
			return nil, err
		}
		if err := signing.AddSignature(existing, key, signer, time.Now()); err != nil {
			return nil, err
		}
		return existing, nil
	}
	return signing.Sign(document, key, signer, time.Now())
}

type signEnvelope struct {
	Signed     bool   `json:"signed"`
	KeyID      string `json:"keyId"`
	Signer     string `json:"signer,omitempty"`
	SignedAt   string `json:"signedAt,omitempty"`
	Signatures int    `json:"signatures"`
}

func verifyCmd(env *Env) *cobra.Command {
	var o verifyOptions
	cmd := command(env, &cobra.Command{
		Use:   "verify DOCUMENT_FILE | - --trusted-keys FILE",
		Short: "Check a document's signatures against keys you trust",
		Long: "Reads a signed document and says what its signatures amount to against the\n" +
			"public keys you name: verified, untrusted, invalid, or unsigned.\n\n" +
			"Verifying needs no server and no directory, so a document can be checked\n" +
			"wherever it arrives. --trusted-keys takes a PEM file, a file of several\n" +
			"keys, or a directory of .pem files, and may be repeated.\n\n" +
			"A signature made by this release also covers its signer label and time. One\n" +
			"made before 1.44 covers the document only: it still verifies, and the report\n" +
			"marks its label and time as not signed. --require-signed-labels refuses it.\n\n" +
			"--min-signers N asks for valid signatures by N distinct keys --trusted-keys\n" +
			"names, as apply --plan does: a two-person rule. Each key counts once.\n\n" +
			"Exit status: 0 verified, 3 untrusted, unsigned, signed by fewer than\n" +
			"--min-signers trusted keys, or (with --require-signed-labels) a trusted\n" +
			"signature whose label is not signed, 7 usage error, 8 invalid or unreadable.",
		Args: argsBetween(1, 1, "one document file, or - for standard input"),
	}, func(_ context.Context, args []string) error {
		return runVerify(env, o, args)
	})
	f := cmd.Flags()
	f.StringArrayVar(&o.trusted, "trusted-keys", nil, "a public key file or a directory of them; repeatable")
	f.BoolVar(&o.requireSignedLabels, "require-signed-labels", false,
		"refuse a trusted signature that does not cover its signer label and time (made before 1.44)")
	f.IntVar(&o.minSigners, "min-signers", 0,
		"require valid signatures by at least N distinct keys --trusted-keys names")
	f.BoolVar(&o.json, "json", false, "report the result as JSON on standard output")
	envflags.Exclude(f, "trusted-keys", "require-signed-labels", "min-signers", "json")
	return cmd
}

func runVerify(env *Env, o verifyOptions, args []string) (err error) {
	defer func() { err = asJSON(env, o.json, err) }()
	if err := checkMinSigners(o.minSigners, o.trusted); err != nil {
		return err
	}
	trusted, err := signing.LoadTrustedKeys(o.trusted)
	if err != nil {
		return failf("key", "%v", err)
	}
	if o.minSigners > len(trusted) {
		return usagef("--min-signers %d, but --trusted-keys names %s: no document could meet it",
			o.minSigners, plural(len(trusted), "key", "keys"))
	}
	data, name, err := env.readInput(args[0], "the document", maxRequestBytes)
	if err != nil {
		return err
	}

	document := bytes.TrimSpace(data)
	if !signing.IsEnvelope(document) {
		return notApplicable("unsigned", "%s carries no signature", name)
	}
	envelope, derr := signing.Decode(document)
	if derr != nil {
		return failf("signature_invalid", "%s: %v", name, derr)
	}
	result := signing.Verify(envelope, trusted)

	writef(env.Stderr, "%s: %s\n", name, result.Status)
	for _, s := range result.Signers {
		trust := "untrusted"
		if s.Trusted {
			trust = "trusted"
		}
		writef(env.Stderr, "  %s  %s  %s %s%s\n", s.KeyID, trust, safe(s.Signer), safe(s.SignedAt), unsignedLabelNote(s))
	}
	if len(trusted) == 0 && result.Status == signing.Untrusted {
		// "a key this Alder was not told to trust" reads as if a key was
		// named and did not match: none was named at all.
		result.Detail = "no --trusted-keys was given, so no signature was checked"
	}
	// The detail is printed only when it is all there is to say: a refusal
	// below says the same thing in its own line, and twice is noise.
	if result.Detail != "" && result.Status == signing.Verified {
		writef(env.Stderr, "  %s\n", safe(result.Detail))
	}
	unsignedLabels := 0
	if o.requireSignedLabels && result.Status == signing.Verified {
		for _, s := range result.Signers {
			if s.Trusted && !s.MetadataSigned {
				unsignedLabels++
			}
		}
	}
	tooFew := result.Status == signing.Verified && trustedSigners(result) < o.minSigners
	if o.json {
		detail := result.Detail
		if tooFew {
			// "verified" alone, with exit 3, would leave a script to work out why.
			detail = fmt.Sprintf("signed by %s --trusted-keys names, and --min-signers asks for %d",
				plural(trustedSigners(result), "key", "keys"), o.minSigners)
		}
		if err := writeJSON(env, verifyEnvelope{Status: string(result.Status), Signers: result.Signers,
			Detail: detail, Payload: payloadSummary(envelope.Payload)}); err != nil {
			return err
		}
		// The result is the answer and is already written; what follows only
		// sets the exit status, so no second JSON document.
		switch {
		case result.Status == signing.Verified && (unsignedLabels > 0 || tooFew):
			return &ExitError{Code: ExitNotApplicable}
		case result.Status == signing.Verified:
			return nil
		case result.Status == signing.Invalid:
			return &ExitError{Code: ExitFailed}
		default:
			return &ExitError{Code: ExitNotApplicable}
		}
	}
	switch {
	case tooFew:
		return notApplicable("signatures_too_few",
			"%s is signed by %s --trusted-keys names, and --min-signers asks for %d",
			name, plural(trustedSigners(result), "key", "keys"), o.minSigners)
	case result.Status == signing.Verified && unsignedLabels > 0:
		return notApplicable("signature_labels_unsigned",
			"%s: %s made before 1.44, so the signer label and time are not covered, "+
				"and --require-signed-labels asks for that. Have it signed again with this release", name,
			plural(unsignedLabels, "trusted signature was", "trusted signatures were"))
	case result.Status == signing.Verified:
		return nil
	case result.Status == signing.Invalid:
		return failf("signature_invalid", "%s: %s", name, result.Detail)
	case len(trusted) == 0:
		return notApplicable("signature_unchecked", "%s is signed, and no --trusted-keys was given to check it against", name)
	default:
		return notApplicable("signature_untrusted", "%s is signed by no key --trusted-keys names", name)
	}
}

type verifyEnvelope struct {
	Status  string           `json:"status"`
	Signers []signing.Signer `json:"signers,omitempty"`
	Detail  string           `json:"detail,omitempty"`
	Payload map[string]any   `json:"payload,omitempty"`
}

// payloadSummary is what the signed document says it is, for the report: its
// format, version and kind and nothing else. A verify never prints a
// document's contents.
func payloadSummary(payload []byte) map[string]any {
	var head struct {
		Format  string `json:"format"`
		Version int    `json:"version"`
		Kind    string `json:"kind"`
	}
	if err := json.Unmarshal(payload, &head); err != nil {
		return nil
	}
	out := map[string]any{"format": head.Format, "version": head.Version}
	if head.Kind != "" {
		out["kind"] = head.Kind
	}
	return out
}

// writeOutput writes to a file or to standard output, as --output says.
func writeOutput(env *Env, path string, force bool, write func(io.Writer) error) error {
	if path == "-" {
		return write(env.Stdout)
	}
	return writeFile(path, force, write, nil)
}

// writeJSON prints a command's own answer as one JSON document.
func writeJSON(env *Env, value any) error {
	doc, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return failf("output", "cannot encode the answer: %v", err)
	}
	return writeDocument(env.Stdout, doc)
}
