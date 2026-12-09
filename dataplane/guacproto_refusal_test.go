package main

import (
	"errors"
	"testing"
)

func TestConnectRefusal(t *testing.T) {
	if r, ok := connectRefusal("error", []string{"could not get the password from CyberArk: CyberArk refused the sign-in (401)", "3841"}, nil); !ok || r != "vault_credential_unavailable" {
		t.Fatalf("vault: %q %v", r, ok)
	}
	if r, ok := connectRefusal("error", []string{"Upstream error", "515"}, nil); !ok || r != "guac_connect_error" {
		t.Fatalf("guacd: %q %v", r, ok)
	}
	for _, c := range []struct {
		op   string
		args []string
		err  error
	}{{"ready", []string{"$id"}, nil}, {"error", []string{"only a message"}, nil}, {"", nil, errors.New("EOF")}} {
		if _, ok := connectRefusal(c.op, c.args, c.err); ok {
			t.Fatalf("%+v counted as a refusal", c)
		}
	}
}
