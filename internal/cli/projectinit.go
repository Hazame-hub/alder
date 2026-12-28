package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/spf13/cobra"
	"go.yaml.in/yaml/v3"

	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/envflags"
	"github.com/hazame-hub/alder/internal/ldif"
	"github.com/hazame-hub/alder/internal/project"
	"github.com/hazame-hub/alder/internal/yamlenc"
)

// defaultInitBase is the managed base project init writes without --base: the
// one docs/PROJECT.md's own example starts with.
const defaultInitBase = "ou=people,dc=example,dc=com"

// initLDIFDir is the directory project init writes its example LDIF file into.
const initLDIFDir = "ldif"

type projectInitOptions struct {
	path  string
	base  string
	envs  []string
	force bool
}

func projectInitCmd(env *Env) *cobra.Command {
	var o projectInitOptions
	cmd := command(env, &cobra.Command{
		Use:   "init [--project DIR] [--base DN] [--env NAME]...",
		Short: "Start a project: write an alder.yaml and an example LDIF file",
		Long: "Writes a starting alder.yaml in the project directory (the current one by\n" +
			"default, created if it is missing) and an example LDIF file in ldif/ beside\n" +
			"it, so alder project validate passes on the result and the next step is to\n" +
			"edit them.\n\n" +
			"--base DN is the subtree the project manages (default " + defaultInitBase + ").\n" +
			"The example file describes that entry when its naming attribute is ou, o or\n" +
			"dc, and is a commented example otherwise. --env NAME, repeatable, names an\n" +
			"environment (default dev); each gets a placeholder api-url, host and bind-dn\n" +
			"to edit, and reads its password from ALDER_<NAME>_BIND_PASSWORD. No password\n" +
			"is ever written.\n\n" +
			"Nothing is connected to. An existing alder.yaml or example file is never\n" +
			"replaced without --force, and both are checked before either is written.\n\n" +
			"Exit status: 0 written, 7 usage error (including a file that exists), 8 a\n" +
			"file could not be written.",
		Args: argsBetween(0, 0, "no arguments; name the directory with --project"),
	}, func(_ context.Context, _ []string) error {
		return runProjectInit(env, o)
	})
	f := cmd.Flags()
	f.StringVar(&o.path, "project", "", "the directory to start the project in (default: the current directory)")
	f.StringVar(&o.base, "base", defaultInitBase, "the DN of the subtree the project manages")
	f.StringArrayVar(&o.envs, "env", nil, "an environment to name in alder.yaml; repeatable (default dev)")
	f.BoolVar(&o.force, "force", false, "replace an existing alder.yaml and example file")
	envflags.Exclude(f, "project", "base", "env", "force")
	return cmd
}

// envName is what project init accepts as an environment's name: something a
// person types after --env and that makes a variable name.
var envName = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,62}$`)

func runProjectInit(env *Env, o projectInitOptions) error {
	base, err := dn.Parse(strings.TrimSpace(o.base))
	if err != nil {
		return usagef("--base %q is not a DN: %s", safe(o.base), safe(err.Error()))
	}
	envs := o.envs
	if len(envs) == 0 {
		envs = []string{"dev"}
	}
	seen := map[string]bool{}
	for _, name := range envs {
		if !envName.MatchString(name) {
			return usagef("--env %q: an environment name starts with a letter and holds letters, digits, - and _", safe(name))
		}
		if seen[strings.ToLower(name)] {
			return usagef("--env %s is named twice", name)
		}
		seen[strings.ToLower(name)] = true
	}

	dir := o.path
	if dir == "" {
		dir = "."
	}
	if strings.EqualFold(filepath.Base(dir), "alder.yaml") {
		dir = filepath.Dir(dir)
	}
	yamlPath := filepath.Join(dir, "alder.yaml")
	ldifPath := filepath.Join(dir, initLDIFDir, exampleFileName(base))
	for _, p := range []string{yamlPath, ldifPath} {
		if _, err := os.Lstat(p); err == nil && !o.force {
			return existsError(p)
		}
	}
	// alder.yaml reads every file in ldif/, so one already there becomes part
	// of the new project. Without --force that is refused, rather than handing
	// over a project that may not validate.
	others, _ := filepath.Glob(filepath.Join(dir, initLDIFDir, "*.ldif"))
	for _, other := range others {
		if other != ldifPath && !o.force {
			return &ExitError{Code: ExitUsage, Local: "output_exists", Message: fmt.Sprintf(
				"%s already holds %s, which the new alder.yaml would read; pass --force to start the project anyway",
				filepath.Join(dir, initLDIFDir), filepath.Base(other))}
		}
	}

	example, describesBase := exampleLDIF(base)
	if err := os.MkdirAll(filepath.Dir(ldifPath), 0o750); err != nil {
		return failf("output", "cannot create %s: %v", filepath.Dir(ldifPath), err)
	}
	if err := writeRepoFile(ldifPath, []byte(example), o.force); err != nil {
		return err
	}
	if err := writeRepoFile(yamlPath, []byte(initYAML(base, envs)), o.force); err != nil {
		return err
	}

	// What was written is checked as validate would, so init can never hand
	// over a project that does not validate.
	if _, err := loadProject(env, yamlPath); err != nil {
		var exit *ExitError
		if errors.As(err, &exit) && exit.Code == ExitNotApplicable {
			// Only --force gets here: files that were already in ldif/.
			exit.Message = fmt.Sprintf("wrote %s, and the project does not validate yet: %s", yamlPath,
				strings.TrimPrefix(exit.Message, "the project is not valid: "))
		}
		return err
	}
	what := "an example entry for " + base.String()
	if !describesBase {
		what = "a commented example"
	}
	writef(env.Stdout, "Wrote %s and %s (%s).\n", yamlPath, ldifPath, what)
	projectFlag := ""
	if dir != "." {
		projectFlag = " --project " + dir
	}
	writef(env.Stdout, "Next:\n")
	writef(env.Stdout, "  1. Set api-url, host and bind-dn in %s.\n", yamlPath)
	writef(env.Stdout, "  2. Describe the entries below %s in %s.\n", base, filepath.Join(dir, initLDIFDir)+string(filepath.Separator))
	writef(env.Stdout, "  3. alder project validate%s\n", projectFlag)
	writef(env.Stdout, "  4. With %s set: alder project plan%s --env %s\n", passwordVar(envs[0]), projectFlag, envs[0])
	return nil
}

// writeProjectFile writes a file meant for a repository: readable by
// everyone like any other source file, unlike a snapshot. Without force it
// is created only if absent, so a file made since the check is not replaced.
func writeRepoFile(path string, content []byte, force bool) error {
	flags := os.O_WRONLY | os.O_CREATE | os.O_EXCL
	if force {
		flags = os.O_WRONLY | os.O_CREATE | os.O_TRUNC
	}
	f, err := os.OpenFile(path, flags, 0o644) // #nosec G304 G302 -- the file init was asked to write, in a repository
	if errors.Is(err, fs.ErrExist) {
		return existsError(path)
	}
	if err != nil {
		return failf("output", "cannot create %s: %v", path, err)
	}
	if _, err := f.Write(content); err != nil {
		_ = f.Close()
		return failf("output", "cannot write %s: %v", path, err)
	}
	if err := f.Close(); err != nil {
		return failf("output", "cannot write %s: %v", path, err)
	}
	return nil
}

// exampleFileName names the example file after the base's own value, such as
// people.ldif for ou=people.
func exampleFileName(base dn.DN) string {
	name := "example"
	if rdn := base.RDN(); len(rdn) == 1 {
		clean := strings.Map(func(r rune) rune {
			switch {
			case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-', r == '_':
				return r
			case r >= 'A' && r <= 'Z':
				return r + ('a' - 'A')
			}
			return -1
		}, rdn[0].Value)
		if clean != "" && len(clean) <= 64 {
			name = clean
		}
	}
	return name + ".ldif"
}

// exampleLDIF is the example file: the base entry itself when its naming
// attribute says which structural class it takes, and otherwise a comment
// showing the shape. A desired-state plan leaves every attribute a record
// does not name alone, so describing an existing base this way changes
// nothing but what it names.
func exampleLDIF(base dn.DN) (string, bool) {
	header := "# Entries at or below " + base.String() + ", as they should be. Content\n" +
		"# records only: alder project plan reads this file as desired state, and an\n" +
		"# entry this project's files do not mention is never deleted.\n"
	var class []string
	if rdn := base.RDN(); len(rdn) == 1 {
		switch strings.ToLower(rdn[0].Type) {
		case "ou":
			class = []string{"top", "organizationalUnit"}
		case "o":
			class = []string{"top", "organization"}
		case "dc":
			class = []string{"top", "domain"}
		}
	}
	if class == nil {
		return header + "#\n" +
			"# dn: ou=example," + base.String() + "\n" +
			"# objectClass: top\n" +
			"# objectClass: organizationalUnit\n" +
			"# ou: example\n", false
	}
	rdn := base.RDN()[0]
	attrs := []ldif.Attribute{{Name: "objectClass"}}
	for _, c := range class {
		attrs[0].Values = append(attrs[0].Values, []byte(c))
	}
	attrs = append(attrs, ldif.Attribute{Name: rdn.Type, Values: [][]byte{[]byte(rdn.Value)}})
	body, err := ldif.Marshal([]*ldif.Record{{DN: base, Attrs: attrs}})
	if err != nil {
		return header, false
	}
	return header + "\n" + string(body), true
}

// passwordVar is the variable an environment's password is read from.
func passwordVar(name string) string {
	return "ALDER_" + strings.ToUpper(strings.ReplaceAll(name, "-", "_")) + "_BIND_PASSWORD"
}

// initYAML is the alder.yaml project init writes, commented for the person
// who edits it next.
func initYAML(base dn.DN, envs []string) string {
	// The bind DN's placeholder sits under the domain components, or under
	// the base's top RDN when it has none.
	suffix := base[len(base)-1:]
	for i := range base {
		if strings.EqualFold(base[i][0].Type, "dc") {
			suffix = base[i:]
			break
		}
	}
	var b strings.Builder
	b.WriteString("# An Alder project: see docs/PROJECT.md. alder project validate checks it\n" +
		"# without connecting to anything.\n" +
		"version: 1\n\n" +
		"# The subtrees this project is responsible for, and the LDIF files that\n" +
		"# describe them, relative to this file.\n" +
		"managed:\n")
	writef(&b, "  - base: %s\n", yamlDN(base.String()))
	writef(&b, "    files: [%s/*.ldif]\n\n", initLDIFDir)
	b.WriteString("# Where each environment connects. A password is named, never written:\n" +
		"# bind-password-env names a variable, bind-password-file a file.\n" +
		"environments:\n")
	for _, name := range envs {
		writef(&b, "  %s:\n", name)
		b.WriteString("    api-url: http://127.0.0.1:8443   # the alder serve to plan through\n")
		b.WriteString("    host: localhost                  # the directory\n")
		writef(&b, "    bind-dn: %s\n", yamlDN("cn=admin,"+suffix.String()))
		writef(&b, "    bind-password-env: %s\n", passwordVar(name))
	}
	return b.String()
}

// plainDN is a DN YAML reads as the same string written plain.
var plainDN = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9=,. _-]*[A-Za-z0-9]$`)

func yamlDN(s string) string {
	if plainDN.MatchString(s) && !strings.Contains(s, " #") {
		return s
	}
	return yamlenc.Scalar(s)
}

// projectEnvironments completes --env with the names alder.yaml gives, read
// from --project or the current directory. A project that does not load
// completes nothing rather than a guess.
func projectEnvironments(cmd *cobra.Command, _ []string, toComplete string) ([]string, cobra.ShellCompDirective) {
	path, _ := cmd.Flags().GetString("project")
	file, err := project.Locate(path)
	if err != nil {
		return nil, cobra.ShellCompDirectiveNoFileComp
	}
	var names []string
	for _, name := range environmentNamesIn(file) {
		if strings.HasPrefix(name, toComplete) {
			names = append(names, name)
		}
	}
	return names, cobra.ShellCompDirectiveNoFileComp
}

// environmentNamesIn reads only the environments' names from alder.yaml, in
// the file's order, so a project whose LDIF does not validate yet still
// completes. It reads at most 1 MB, as a completion must never hang a shell.
func environmentNamesIn(file string) []string {
	f, err := os.Open(file) // #nosec G304 -- the alder.yaml --project names, read for its environment names only
	if err != nil {
		return nil
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, 1<<20))
	if err != nil {
		return nil
	}
	var doc struct {
		Environments yaml.Node `yaml:"environments"`
	}
	if yaml.Unmarshal(data, &doc) != nil || doc.Environments.Kind != yaml.MappingNode {
		return nil
	}
	var names []string
	for i := 0; i+1 < len(doc.Environments.Content); i += 2 {
		names = append(names, doc.Environments.Content[i].Value)
	}
	return names
}
