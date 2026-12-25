package cli

import (
	"fmt"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// Help, the same on every command.
//
// pflag 1.1 prints every boolean flag as --yes[=true|false], which is thirty
// spellings of noise on one screen for something nobody types: a boolean
// flag is given or not. The usage below is cobra's own, with that suffix
// removed and the columns closed up again. It also gives each command an
// "Exit status" line, since a script switches on the code, and groups the
// root's commands by what they are for.

// Command groups on the root's help.
const (
	groupDirectory = "directory"
	groupProject   = "project"
	groupSigning   = "signing"
	groupServer    = "server"
)

// ConfigureHelp sets the usage and the command groups on the root. It is
// called once the commands are added.
func ConfigureHelp(root *cobra.Command) {
	root.AddGroup(
		&cobra.Group{ID: groupDirectory, Title: "Reading and changing a directory (through a running alder serve):"},
		&cobra.Group{ID: groupProject, Title: "Projects, packages and checks:"},
		&cobra.Group{ID: groupSigning, Title: "Signing (offline):"},
		&cobra.Group{ID: groupServer, Title: "The server:"},
	)
	groups := map[string]string{
		"snapshot": groupDirectory, "diff": groupDirectory, "plan": groupDirectory, "apply": groupDirectory,
		"replication": groupDirectory, "indexes": groupDirectory, "get": groupDirectory, "search": groupDirectory,
		"project": groupProject, "package": groupProject, "preflight": groupProject,
		"key": groupSigning, "sign": groupSigning, "verify": groupSigning,
		"serve": groupServer,
	}
	for _, c := range root.Commands() {
		if id, ok := groups[c.Name()]; ok {
			c.GroupID = id
		}
	}
	root.SetUsageFunc(usage)
	completeValues(root)
}

// flagValues are the values shell completion offers for a flag of that name,
// wherever it appears.
var flagValues = map[string][]string{
	"tls":   {"ldaps", "starttls", "plaintext"},
	"kind":  {"data", "schema", "config"},
	"mode":  {"changes", "desired"},
	"scope": {"sub", "one", "base"},
}

func completeValues(c *cobra.Command) {
	for name, values := range flagValues {
		if c.Flags().Lookup(name) != nil {
			_ = c.RegisterFlagCompletionFunc(name, cobra.FixedCompletions(values, cobra.ShellCompDirectiveNoFileComp))
		}
	}
	for _, sub := range c.Commands() {
		completeValues(sub)
	}
}

// genericExitStatus is said for a command whose own help names no exit
// status: every command exits 0, 7 or 8 at least.
const genericExitStatus = "Exit status: 0 success, 7 usage error, 8 failure."

// usage is cobra's default usage, with plain boolean flags and an exit status.
func usage(c *cobra.Command) error {
	w := c.OutOrStderr()
	writef(w, "Usage:")
	if c.Runnable() {
		writef(w, "\n  %s", c.UseLine())
	}
	if c.HasAvailableSubCommands() {
		writef(w, "\n  %s [command]", c.CommandPath())
	}
	if len(c.Aliases) > 0 {
		writef(w, "\n\nAliases:\n  %s", c.NameAndAliases())
	}
	if c.HasExample() {
		writef(w, "\n\nExamples:\n%s", c.Example)
	}
	if c.HasAvailableSubCommands() {
		cmds := c.Commands()
		list := func(title, group string) {
			first := true
			for _, sub := range cmds {
				if sub.GroupID != group || (!sub.IsAvailableCommand() && sub.Name() != "help") {
					continue
				}
				if first {
					writef(w, "\n\n%s", title)
					first = false
				}
				writef(w, "\n  %-*s %s", sub.NamePadding(), sub.Name(), sub.Short)
			}
		}
		if len(c.Groups()) == 0 {
			list("Available Commands:", "")
		} else {
			for _, g := range c.Groups() {
				list(g.Title, g.ID)
			}
			list("Other commands:", "")
		}
	}
	if c.HasAvailableLocalFlags() {
		writef(w, "\n\nFlags:\n%s", flagUsages(c.LocalFlags()))
	}
	if c.HasAvailableInheritedFlags() {
		writef(w, "\n\nGlobal Flags:\n%s", flagUsages(c.InheritedFlags()))
	}
	if c.Runnable() && c.HasParent() && !strings.Contains(c.Long, "Exit status") {
		writef(w, "\n\n%s", genericExitStatus)
	}
	if c.HasAvailableSubCommands() {
		writef(w, "\n\nUse \"%s [command] --help\" for more information about a command.", c.CommandPath())
	}
	writeln(w)
	return nil
}

// flagUsages is pflag's flag list without "[=true|false]" after each boolean
// flag, realigned.
func flagUsages(fs *pflag.FlagSet) string {
	const marker = "[=true|false]"
	raw := strings.TrimRight(fs.FlagUsages(), " \n")
	lines := strings.Split(raw, "\n")
	// pflag aligns every description to one column. Find it, take the suffix
	// out of each flag's name, and align to the longest name that is left.
	type row struct{ name, rest string }
	rows := make([]row, len(lines))
	longest := 0
	column := -1
	for _, l := range lines {
		if strings.HasPrefix(strings.TrimLeft(l, " "), "-") {
			if i := descriptionColumn(l); i > 0 {
				column = i
				break
			}
		}
	}
	for i, l := range lines {
		isFlag := strings.HasPrefix(strings.TrimLeft(l, " "), "-") && column > 0 && len(l) >= column
		if !isFlag {
			rows[i] = row{rest: l}
			continue
		}
		name := strings.Replace(strings.TrimRight(l[:column], " "), marker, "", 1)
		rows[i] = row{name: name, rest: l[column:]}
		if len(name) > longest {
			longest = len(name)
		}
	}
	var b strings.Builder
	for i, r := range rows {
		if i > 0 {
			b.WriteByte('\n')
		}
		if r.name == "" {
			// A continuation line of a description that has a line break
			// of its own: indented to the new column instead of the old.
			if column > 0 && strings.TrimSpace(r.rest) != "" && len(r.rest) >= column &&
				strings.TrimSpace(r.rest[:column]) == "" {
				_, _ = fmt.Fprintf(&b, "%s%s", strings.Repeat(" ", longest+3), r.rest[column:])
			} else {
				b.WriteString(r.rest)
			}
			continue
		}
		_, _ = fmt.Fprintf(&b, "%-*s   %s", longest, r.name, r.rest)
	}
	return b.String()
}

// descriptionColumn is where pflag starts a flag's description: after the
// indent, the name with its value placeholder, and at least three spaces. A
// name never holds three spaces in a row.
func descriptionColumn(line string) int {
	trimmed := strings.TrimLeft(line, " ")
	j := strings.Index(trimmed, "   ")
	if j < 0 {
		return -1
	}
	k := len(line) - len(trimmed) + j
	for k < len(line) && line[k] == ' ' {
		k++
	}
	return k
}
