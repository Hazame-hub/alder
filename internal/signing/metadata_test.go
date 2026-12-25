package signing

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

// A version 2 signature covers its signer label and signedAt: editing either
// after signing makes it invalid, where version 1 still said "verified".
func TestEditingTheSignerOrTheTimeInvalidatesASignature(t *testing.T) {
	pub, priv := keys(t)
	good := string(signed_(t, payload, priv, "alice"))
	if _, result, err := Open([]byte(good), trust(pub)); err != nil || result.Status != Verified ||
		!result.Signers[0].MetadataSigned {
		t.Fatalf("the untouched document: %+v, %v", result, err)
	}
	for name, edited := range map[string]string{
		"the signer":        strings.Replace(good, `"signer": "alice"`, `"signer": "mallory"`, 1),
		"the time":          strings.Replace(good, `"signedAt": "2026-09-23T10:00:00Z"`, `"signedAt": "2020-01-01T00:00:00Z"`, 1),
		"the label removed": strings.Replace(good, `"signer": "alice",`, ``, 1),
		"downgraded to v1": strings.Replace(good, `,
      "version": 2`, ``, 1),
	} {
		t.Run(name, func(t *testing.T) {
			if edited == good {
				t.Fatal("the edit did not apply")
			}
			_, result, err := Open([]byte(edited), trust(pub))
			if err == nil || !errors.Is(err, ErrInvalid) || result.Status != Invalid {
				t.Fatalf("an edited %s was accepted: %+v, %v", name, result, err)
			}
		})
	}
}

// A document signed by a release before signatures covered their labels
// still verifies, and the result says its label and time are not covered.
func TestAVersion1SignatureStillVerifiesAndSaysItsLabelIsNotSigned(t *testing.T) {
	doc, err := os.ReadFile("testdata/v1.signed.json")
	if err != nil {
		t.Fatal(err)
	}
	trusted, err := LoadTrustedKeys([]string{"testdata/v1.pub.pem"})
	if err != nil {
		t.Fatal(err)
	}
	_, result, err := Open(doc, trusted)
	if err != nil || result.Status != Verified {
		t.Fatalf("a document signed by 1.43: %+v, %v", result, err)
	}
	if result.Signers[0].MetadataSigned {
		t.Error("a version 1 signature was reported as covering its label and time")
	}
	// Its label can still be edited unnoticed: that is the reason for the
	// warning, and why version 2 exists.
	edited := strings.Replace(string(doc), `"signer": "ci"`, `"signer": "cx"`, 1)
	if _, result, err := Open([]byte(edited), trusted); err != nil || result.Status != Verified ||
		result.Signers[0].MetadataSigned {
		t.Fatalf("an edited version 1 label: %+v, %v", result, err)
	}

	// A second signer adds a version 2 signature beside it; the envelope
	// becomes version 2, and both verify, each for what it covers.
	e, err := Decode(doc)
	if err != nil {
		t.Fatal(err)
	}
	pub2, priv2 := keys(t)
	if err := AddSignature(e, priv2, "bob", time.Now()); err != nil {
		t.Fatal(err)
	}
	if e.Version != 2 || e.Signatures[0].Version != 0 || e.Signatures[1].Version != 2 {
		t.Fatalf("versions: envelope %d, signatures %d and %d", e.Version, e.Signatures[0].Version, e.Signatures[1].Version)
	}
	trusted.Add(pub2)
	result = Verify(e, trusted)
	if result.Status != Verified || len(result.Signers) != 2 ||
		result.Signers[0].MetadataSigned || !result.Signers[1].MetadataSigned {
		t.Fatalf("a mixed envelope: %+v", result)
	}
}

// A version 2 signature cannot be carried in an envelope that claims
// version 1, which a release that does not know version 2 would misread.
func TestAVersion2SignatureInAVersion1EnvelopeIsRefused(t *testing.T) {
	_, priv := keys(t)
	good := string(signed_(t, payload, priv, "alice"))
	_, err := Decode([]byte(strings.Replace(good, `"version": 2`, `"version": 1`, 1)))
	if !errors.Is(err, ErrInvalid) {
		t.Fatalf("got %v", err)
	}
	_, err = Decode([]byte(strings.Replace(good, `"version": 2,
      "value"`, `"version": 3,
      "value"`, 1)))
	if !errors.Is(err, ErrUnsupportedVersion) {
		t.Fatalf("a signature from the future: %v", err)
	}
}
