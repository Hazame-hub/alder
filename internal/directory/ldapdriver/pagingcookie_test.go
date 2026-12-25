package ldapdriver

import (
	"errors"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
)

func TestAPagingCookieContinuesOnlyOnTheConnectionThatIssuedIt(t *testing.T) {
	a, b := nextConnGen(), nextConnGen()
	server := []byte{0x86, 0x00, 0xff}
	stamped := stampCookie(a, server)
	got, err := unstampCookie(a, stamped)
	if err != nil || string(got) != string(server) {
		t.Fatalf("on its own connection: %x, %v", got, err)
	}
	if _, err := unstampCookie(b, stamped); !errors.Is(err, directory.ErrPagingCookieOutlived) {
		t.Errorf("on another connection: %v, want ErrPagingCookieOutlived", err)
	}
	if _, err := unstampCookie(a, server[:2]); !errors.Is(err, directory.ErrPagingCookieOutlived) {
		t.Errorf("an unstamped cookie: %v, want ErrPagingCookieOutlived", err)
	}
	if stampCookie(a, nil) != nil {
		t.Error("no cookie stamped into one")
	}
}
