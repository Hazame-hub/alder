package cli

import (
	"regexp"
	"strings"
)

// safe makes text that came from a directory fit to print on a terminal.
//
// A value, a DN or an error message is directory data, and directory data can
// hold control characters: escape sequences that move the cursor, clear the
// screen or rewrite a window title, and bidirectional overrides that make one
// DN display as another. Printed as they are, they are acted on. So they are
// shown as escapes instead. Everything printable, in any script, is left alone.
func safe(s string) string {
	clean := true
	for _, r := range s {
		if unsafeRune(r) {
			clean = false
			break
		}
	}
	if clean {
		return s
	}
	var b strings.Builder
	for _, r := range s {
		switch {
		case r < 0x80 && unsafeRune(r):
			writef(&b, `\x%02x`, r)
		case unsafeRune(r):
			writef(&b, `\u%04x`, r)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// safeLines is safe for a message Alder composed over several lines: each line
// is made safe, and the line breaks Alder put there are kept.
//
// It is the last line of defence where every error is printed, not the first.
// A value from a directory or a repository can hold a newline of its own, and
// keeping it would let the value start a line of its choosing -- in a CI log,
// a workflow command -- so what interpolates one escapes it with safe first.
// What this catches is the escape sequence a path nobody thought of let
// through.
func safeLines(s string) string {
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		lines[i] = safe(line)
	}
	return strings.Join(lines, "\n")
}

// yamlFieldLine is how the YAML library starts each line after the first of
// an error: two spaces, "line", its number.
var yamlFieldLine = regexp.MustCompile(`^  line [0-9]+: `)

// problemLines is safe for a project problem, keeping the line breaks of a
// YAML library's error as breaks. Only a break followed by the library's own
// "  line N: " is kept: any other, which could come from a key in the file,
// is escaped as safe escapes it, so the file cannot start a line of its own
// in a CI log, where a line can be a workflow command.
func problemLines(s string) string {
	parts := strings.Split(strings.TrimRight(s, "\n"), "\n")
	lines := []string{parts[0]}
	for _, part := range parts[1:] {
		if yamlFieldLine.MatchString(part) {
			lines = append(lines, part)
			continue
		}
		lines[len(lines)-1] += "\n" + part
	}
	for i, line := range lines {
		lines[i] = safe(line)
	}
	return strings.Join(lines, "\n")
}

func unsafeRune(r rune) bool {
	switch {
	case r < 0x20, r == 0x7f:
		return true
	case r >= 0x80 && r <= 0x9f:
		return true
	case r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069:
		// Bidirectional embeddings, overrides and isolates.
		return true
	case r == 0x200e, r == 0x200f, r == 0x061c:
		// The implicit directional marks, which reorder what surrounds them.
		// The same set the web interface escapes (web/src/lib/display.ts).
		return true
	}
	return false
}
