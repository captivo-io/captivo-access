package main

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
	"github.com/kurtserdar/captivo-access/tunnel"
)

// controlPair runs runControl over an in-memory yamux session and returns the
// connector's end of the control stream, after the hello and the opening policy.
func controlPair(t *testing.T, ctrl *ControlClient) net.Conn {
	t.Helper()
	a, b := net.Pipe()
	dp, err := yamux.Client(a, nil)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := yamux.Server(b, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dp.Close(); conn.Close() })
	go runControl(&Session{mux: dp}, "c1", ctrl, &tunnel.Policy{})
	st, err := conn.AcceptStream()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ { // hello, policy
		if _, err := tunnel.ReadFrame(st); err != nil {
			t.Fatal(err)
		}
	}
	return st
}

func TestControlRelaysARecordingReportAndAcksIt(t *testing.T) {
	var got struct {
		ConnectorID string                 `json:"connectorId"`
		Items       []tunnel.RecReportItem `json:"items"`
	}
	var calls atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/internal/recording/report" || r.Header.Get("x-dataplane-secret") != "s" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		calls.Add(1)
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer cp.Close()
	st := controlPair(t, NewControlClient(cp.URL, "s"))

	item := tunnel.RecReportItem{TenantID: "t1", RecordingKey: "k1", Video: true, DurationMs: 9000, StoredBytes: 1234}
	b, _ := json.Marshal(tunnel.RecReport{Kind: "recreport", Items: []tunnel.RecReportItem{item}})
	if err := tunnel.WriteFrame(st, b); err != nil {
		t.Fatal(err)
	}
	_ = st.SetReadDeadline(time.Now().Add(5 * time.Second))
	f, err := tunnel.ReadFrame(st)
	if err != nil {
		t.Fatalf("no ack: %v", err)
	}
	var ack tunnel.RecReportAck
	if err := json.Unmarshal(f, &ack); err != nil || ack.Kind != "recreportack" || len(ack.Items) != 1 || ack.Items[0] != item {
		t.Fatalf("ack %s", f)
	}
	if calls.Load() != 1 || got.ConnectorID != "c1" || len(got.Items) != 1 || got.Items[0] != item {
		t.Fatalf("relayed %+v", got)
	}
}

func TestControlDoesNotAckAReportTheControlPlaneRefused(t *testing.T) {
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer cp.Close()
	st := controlPair(t, NewControlClient(cp.URL, "s"))

	b, _ := json.Marshal(tunnel.RecReport{Kind: "recreport", Items: []tunnel.RecReportItem{{TenantID: "t1", RecordingKey: "k1"}}})
	if err := tunnel.WriteFrame(st, b); err != nil {
		t.Fatal(err)
	}
	_ = st.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if f, err := tunnel.ReadFrame(st); err == nil {
		t.Fatalf("acked a report that was not recorded: %s", f)
	}
}

func TestVersionAtLeast(t *testing.T) {
	for _, c := range []struct {
		v    string
		want bool
	}{
		{"2.22.0", true}, {"v2.22.1", true}, {"2.23.0-rc1", true}, {"3.0.0", true},
		{"2.21.9", false}, {"2.9.99", false}, {"dev", false}, {"", false},
	} {
		if got := versionAtLeast(c.v, "2.22.0"); got != c.want {
			t.Fatalf("versionAtLeast(%q) = %v", c.v, got)
		}
	}
}

func TestNotifyRecDoneOnlyToConnectorsThatKnowIt(t *testing.T) {
	for _, c := range []struct {
		version string
		want    bool
	}{{"2.22.0", true}, {"2.21.0", false}, {"", false}} {
		a, b := net.Pipe()
		dp, _ := yamux.Client(a, nil)
		conn, _ := yamux.Server(b, nil)
		s := &Session{mux: dp}
		if c.version != "" {
			s.SetTelemetry(&tunnel.Telemetry{Version: c.version})
		}
		got := make(chan []byte, 1)
		go func() {
			st, err := conn.AcceptStream()
			if err != nil {
				return
			}
			f, _ := tunnel.ReadFrame(st)
			got <- f
		}()
		notifyRecDone(s, "t1", "k1")
		select {
		case f := <-got:
			var d tunnel.RecDone
			if !c.want || json.Unmarshal(f, &d) != nil || d.Kind != "recdone" || d.TenantID != "t1" || d.RecordingKey != "k1" {
				t.Fatalf("version %q: sent %s", c.version, f)
			}
		case <-time.After(300 * time.Millisecond):
			if c.want {
				t.Fatalf("version %q: nothing sent", c.version)
			}
		}
		dp.Close()
		conn.Close()
	}
}

func TestAnUnansweredStatusPushesNoPolicy(t *testing.T) {
	a, b := net.Pipe()
	dp, _ := yamux.Client(a, nil)
	conn, _ := yamux.Server(b, nil)
	defer dp.Close()
	defer conn.Close()
	sess := &Session{mux: dp}
	go runControl(sess, "c1", nil, nil)
	st, err := conn.AcceptStream()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tunnel.ReadFrame(st); err != nil { // hello
		t.Fatal(err)
	}
	var asked atomic.Int32
	go pushWhenKnown(sess, dp.CloseChan(), func() (tunnel.Policy, error) {
		if asked.Add(1) < 3 {
			return connectPolicy("", "", RecordingPolicy{}), errors.New("down")
		}
		return connectPolicy("10.0.0.0/8:*", "", RecordingPolicy{}), nil
	}, func() {}, 10*time.Millisecond)
	_ = st.SetReadDeadline(time.Now().Add(5 * time.Second))
	f, err := tunnel.ReadFrame(st)
	var p tunnel.Policy
	if err != nil || json.Unmarshal(f, &p) != nil || p.EgressAllowedTargets != "10.0.0.0/8:*" {
		t.Fatalf("the first policy the connector got: %s %v", f, err)
	}
}

func TestAuditEventNamesTheWorkspaceOfItsResource(t *testing.T) {
	siteTenants.note("site-gone", "t9")
	q := NewAuditQueue(4)
	q.Enqueue(AuditEvent{SiteID: "site-gone"})
	q.Enqueue(AuditEvent{SiteID: "site-never-seen"})
	if ev := q.drain(4); ev[0].TenantID != "t9" || ev[1].TenantID != "" {
		t.Fatalf("%+v", ev)
	}
}

func TestAWorkspaceSignOutClosesItsWebSockets(t *testing.T) {
	siteTenants.note("site-ws-a", "ta")
	siteTenants.note("site-ws-b", "tb")
	a, b := false, false
	defer watchWebSocket(&watchedWS{userID: "agent", siteID: "site-ws-a", close: func() { a = true }})()
	defer watchWebSocket(&watchedWS{userID: "agent", siteID: "site-ws-b", close: func() { b = true }})()
	endWebSockets(nil, ticketSelector{TenantID: "ta"}, "session_ended")
	if !a || b {
		t.Fatalf("closed: its own %v, another workspace's %v", a, b)
	}
}

// The connection ends while the control plane is still answering "online".
func TestAnOnlineThatCameTooLateIsTakenBack(t *testing.T) {
	closed := make(chan struct{})
	var asked, gone atomic.Int32
	done := make(chan struct{})
	go func() {
		pushWhenKnown(nil, closed, func() (tunnel.Policy, error) {
			asked.Add(1)
			close(closed)
			return tunnel.Policy{}, nil
		}, func() { gone.Add(1) }, time.Millisecond)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("still asking for a connector that is gone")
	}
	if asked.Load() != 1 || gone.Load() != 1 {
		t.Fatalf("asked %d, taken back %d", asked.Load(), gone.Load())
	}
}

// What an isolated session's last events say after its resource was deleted.
func TestAnIsolatedSessionsResourceIsRemembered(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"transport":"kasm","tenantId":"t-iso"}`))
	}))
	defer srv.Close()
	if _, ok := kasmDescriptor(&ControlClient{BaseURL: srv.URL, HTTP: srv.Client()}, "u", "site-iso"); !ok {
		t.Fatal("no descriptor")
	}
	if got := siteTenants.of("site-iso"); got != "t-iso" {
		t.Fatalf("workspace %q", got)
	}
}
