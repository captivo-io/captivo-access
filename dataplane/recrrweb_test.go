package main

import (
	"fmt"
	"strings"
	"testing"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// TestRrwebEventsNeverReachTheControlPlane is the slice-level contract for the one
// recording source that does not pass through the connector on its own: the
// visitor's browser posts straight to this proxy. The bytes must be split off to
// the connector and only the index may travel.
func TestRrwebEventsNeverReachTheControlPlane(t *testing.T) {
	ctrl := &fakeControl{}
	p := &BrowserProxy{ctrl: ctrl, reg: NewRegistry()}

	p.sendRrwebToConnector("c-offline", "acme", "u1", "s1", "host",
		[]byte(`{"recordingKey":"k9","seq":7,"events":[{"type":3,"data":{"text":"password123"}}]}`))

	body := string(ctrl.sentBody)
	if strings.Contains(body, "password123") || strings.Contains(body, "events") {
		t.Fatalf("event content reached the control plane: %s", body)
	}
	// Even with the connector offline the index must land, or an admin cannot tell
	// a session happened at all.
	if !strings.Contains(body, `"recordingKey":"k9"`) || !strings.Contains(body, `"seq":7`) {
		t.Fatalf("index did not reach the control plane: %s", body)
	}
}

func TestRrwebIgnoresAnUnparseableBatch(t *testing.T) {
	ctrl := &fakeControl{}
	p := &BrowserProxy{ctrl: ctrl, reg: NewRegistry()}
	p.sendRrwebToConnector("c1", "acme", "u1", "s1", "host", []byte("not json"))
	if len(ctrl.sentBody) != 0 {
		t.Fatalf("a malformed batch produced an index row: %s", ctrl.sentBody)
	}
}

// A piece of an event too big for one body is stored as sent, with no newline
// added: the pieces only make one line again if nothing comes between them.
func TestRrwebStoresATextPieceAsIs(t *testing.T) {
	for _, tc := range []struct {
		body, want string
		bytes      int // counted for the index: the piece, or the events without their newline
	}{
		{`{"recordingKey":"k","seq":3,"text":"[{\"type\":2,\"data\":\"ab"}`, `[{"type":2,"data":"ab`, 21},
		{`{"recordingKey":"k","seq":4,"text":"cd\"}]\n"}`, "cd\"}]\n", 6},
		{`{"recordingKey":"k","seq":5,"events":[{"type":3}]}`, "[{\"type\":3}]\n", 12},
	} {
		sess, got, cleanup := fakeConnector(t, tunnel.RecWriteResponse{Written: 1})
		reg := NewRegistry()
		reg.Set("c1", sess)
		ctrl := &fakeControl{}
		(&BrowserProxy{ctrl: ctrl, reg: reg}).sendRrwebToConnector("c1", "acme", "u1", "s1", "host", []byte(tc.body))
		cleanup()
		if string(got.Data) != tc.want {
			t.Fatalf("%s: stored %q, want %q", tc.body, got.Data, tc.want)
		}
		if !strings.Contains(string(ctrl.sentBody), fmt.Sprintf(`"bytes":%d`, tc.bytes)) {
			t.Fatalf("%s: index %s", tc.body, ctrl.sentBody)
		}
	}
}
