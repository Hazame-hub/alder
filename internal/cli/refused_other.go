//go:build !windows

package cli

import (
	"errors"
	"syscall"
)

// connectionRefused reports whether a dial found nothing listening.
func connectionRefused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED)
}
