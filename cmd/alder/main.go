// Command alder is the Alder directory engineering tool.
//
// "alder serve" starts the web UI and the API. The other commands -- snapshot,
// diff, plan, apply and version -- are a client of that API, in internal/cli.
// They were left out until 1.8 on the grounds that a second, half-maintained
// interface to the same operations is a liability. They are not a second
// interface to the operations: they call the same endpoints the web interface
// calls, and implement none of what those endpoints do. That is the condition
// under which they exist.
package main

import (
	"context"
	"fmt"
	"os"
	"runtime/debug"

	"github.com/spf13/cobra"

	"github.com/hazame-hub/alder/internal/cli"
)

// version is set by the linker in release builds.
var version = "dev"

func main() {
	env := cli.OSEnv(buildVersion())
	os.Exit(cli.Execute(context.Background(), rootWith(env), env, os.Args[1:]))
}

func rootWith(env *cli.Env) *cobra.Command {
	root := &cobra.Command{
		Use:   "alder",
		Short: "A directory engineering tool for OpenLDAP and 389 Directory Server",
		Long: "Alder engineers LDAP directories, from the command line and in a web UI.\n\n" +
			"Snapshot, compare, plan and apply changes; keep a directory's intended\n" +
			"state in a project; sign what you hand over. Nothing is written to a\n" +
			"directory without showing the exact change first.\n\n" +
			"Getting started: run alder serve (the web UI and the API), then point\n" +
			"the directory commands at it with --api-url or ALDER_API_URL, and the\n" +
			"directory with --host, --bind-dn and ALDER_BIND_PASSWORD. The signing\n" +
			"commands and project validate need neither. docs/GETTING-STARTED.md\n" +
			"walks through it.",
		SilenceUsage: true,
		Version:      buildVersion(),
	}
	root.AddCommand(serveCmd())
	root.AddCommand(cli.Commands(env)...)
	cli.ConfigureHelp(root)
	return root
}

func buildVersion() string {
	if version != "dev" {
		return version
	}
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return version
	}
	var revision, modified string
	for _, s := range info.Settings {
		switch s.Key {
		case "vcs.revision":
			if len(s.Value) >= 12 {
				revision = s.Value[:12]
			}
		case "vcs.modified":
			if s.Value == "true" {
				modified = "-dirty"
			}
		}
	}
	if revision == "" {
		return version
	}
	return fmt.Sprintf("%s+%s%s", version, revision, modified)
}
