package cli

import (
	"errors"
	"syscall"
)

// wsaeconnrefused is Winsock's "connection refused" (WSAECONNREFUSED). On
// Windows a refused dial carries it rather than syscall.ECONNREFUSED, which
// is a value Go invents there and no dial returns.
const wsaeconnrefused syscall.Errno = 10061

// connectionRefused reports whether a dial found nothing listening.
func connectionRefused(err error) bool {
	return errors.Is(err, wsaeconnrefused) || errors.Is(err, syscall.ECONNREFUSED)
}
