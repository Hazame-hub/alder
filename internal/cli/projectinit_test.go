package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// project init writes a project that validates, names no password, and
// never replaces a file without --force.
func TestProjectInitWritesAProjectThatValidates(t *testing.T) {
	s := newStub(t)
	dir := filepath.Join(t.TempDir(), "directory")

	r := s.run(t, projectRun, "project", "init", "--project", dir, "--base", "ou=groups,dc=alder,dc=test",
		"--env", "dev", "--env", "prod-eu")
	expectCode(t, r, ExitOK)
	yaml, err := os.ReadFile(filepath.Join(dir, "alder.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"base: ou=groups,dc=alder,dc=test", "files: [ldif/*.ldif]",
		"bind-password-env: ALDER_DEV_BIND_PASSWORD", "bind-password-env: ALDER_PROD_EU_BIND_PASSWORD",
		"bind-dn: cn=admin,dc=alder,dc=test"} {
		if !strings.Contains(string(yaml), want) {
			t.Errorf("alder.yaml lacks %q:\n%s", want, yaml)
		}
	}
	example, err := os.ReadFile(filepath.Join(dir, "ldif", "groups.ldif"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(example), "dn: ou=groups,dc=alder,dc=test\nobjectClass: top\nobjectClass: organizationalUnit\nou: groups\n") {
		t.Errorf("example:\n%s", example)
	}
	if !strings.Contains(r.stdout, "alder project validate --project "+dir) {
		t.Errorf("stdout does not say what is next:\n%s", r.stdout)
	}

	v := s.run(t, projectRun, "project", "validate", "--project", dir)
	expectCode(t, v, ExitOK)
	if !strings.Contains(v.stdout, "1 entry in 1 managed subtree; environments: dev, prod-eu") {
		t.Errorf("validate: %s", v.stdout)
	}

	again := s.run(t, projectRun, "project", "init", "--project", dir, "--base", "ou=groups,dc=alder,dc=test")
	expectCode(t, again, ExitUsage)
	if !strings.Contains(again.stderr, "pass --force") {
		t.Errorf("stderr: %s", again.stderr)
	}
	expectCode(t, s.run(t, projectRun, "project", "init", "--project", dir, "--base", "ou=groups,dc=alder,dc=test", "--force"), ExitOK)

	// Another file in ldif/ would become part of the new project.
	fresh := t.TempDir()
	if err := os.MkdirAll(filepath.Join(fresh, "ldif"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fresh, "ldif", "theirs.ldif"), []byte(projectAlice), 0o600); err != nil {
		t.Fatal(err)
	}
	other := s.run(t, projectRun, "project", "init", "--project", fresh)
	expectCode(t, other, ExitUsage)
	if !strings.Contains(other.stderr, "theirs.ldif") {
		t.Errorf("stderr: %s", other.stderr)
	}
	// With --force it is written, and said not to validate yet.
	forced := s.run(t, projectRun, "project", "init", "--project", fresh, "--force")
	expectCode(t, forced, ExitNotApplicable)
	if !strings.Contains(forced.stderr, "does not validate yet") {
		t.Errorf("stderr: %s", forced.stderr)
	}
}

func TestProjectInitWithABaseItCannotDescribeWritesAComment(t *testing.T) {
	s := newStub(t)
	dir := t.TempDir()
	expectCode(t, s.run(t, projectRun, "project", "init", "--project", dir, "--base", "cn=apps,o=Ex Corp"), ExitOK)
	expectCode(t, s.run(t, projectRun, "project", "validate", "--project", dir), ExitOK)
	yaml, _ := os.ReadFile(filepath.Join(dir, "alder.yaml"))
	if !strings.Contains(string(yaml), `bind-dn: cn=admin,o=Ex Corp`) {
		t.Errorf("alder.yaml:\n%s", yaml)
	}
}

func TestProjectInitRefusesWhatItCannotWrite(t *testing.T) {
	s := newStub(t)
	dir := t.TempDir()
	for _, args := range [][]string{
		{"--base", "not a dn"},
		{"--env", "two words"},
		{"--env", "dev", "--env", "DEV"},
	} {
		r := s.run(t, projectRun, append([]string{"project", "init", "--project", dir}, args...)...)
		expectCode(t, r, ExitUsage)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Errorf("a refused init wrote %d files", len(entries))
	}
}

// --env completes the environments alder.yaml names, even when its LDIF does
// not validate yet.
func TestProjectEnvCompletesFromAlderYAML(t *testing.T) {
	s := newStub(t)
	dir := writeProject(t, s, map[string]string{"people/broken.ldif": "not ldif"})
	for _, sub := range []string{"plan", "apply"} {
		r := s.run(t, projectRun, "__complete", "project", sub, "--project", dir, "--env", "")
		if !strings.Contains(r.stdout, "dev\nprod\n") {
			t.Errorf("%s: %q", sub, r.stdout)
		}
	}
	r := s.run(t, projectRun, "__complete", "project", "plan", "--project", dir, "--env", "pr")
	if strings.Contains(r.stdout, "dev") || !strings.Contains(r.stdout, "prod") {
		t.Errorf("prefix: %q", r.stdout)
	}
}
