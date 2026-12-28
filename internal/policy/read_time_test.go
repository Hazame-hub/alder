package policy

import "testing"

// A lock time is shown as words wherever the server writes it, in every form
// RFC 4517 allows, and ppolicy's permanent lock is named rather than dated.
func TestReadableTimeReadsEveryGeneralizedTimeForm(t *testing.T) {
	for value, want := range map[string]string{
		"20261225101112Z":        "25 Dec 2026, 10:11 UTC",
		"20261225101112.123456Z": "25 Dec 2026, 10:11 UTC",
		"20261225101112+0100":    "25 Dec 2026, 09:11 UTC",
		"202612251011Z":          "25 Dec 2026, 10:11 UTC",
		"000001010000Z":          "no automatic release",
		"TRUE":                   "",
	} {
		if got := readableTime(value); got != want {
			t.Errorf("readableTime(%q) = %q, want %q", value, got, want)
		}
	}
}
