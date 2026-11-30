package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/hashicorp/yamux"
	"github.com/kurtserdar/captivo-access/tunnel"
)

// A resource set to send its public address tells the connector to use the
// proxy host as the Host header and passes Origin/Referer as the browser sent
// them; one that is not keeps the internal address on both.
func TestSendPublicHostReachesTheConnector(t *testing.T) {
	for _, on := range []bool{false, true} {
		a, b := net.Pipe()
		srv, _ := yamux.Server(a, tunnel.SessionConfig())
		cli, _ := yamux.Client(b, tunnel.SessionConfig())
		var got tunnel.DialRequest
		done := make(chan struct{})
		go func() {
			defer close(done)
			st, err := cli.Accept()
			if err != nil {
				return
			}
			defer st.Close()
			rb, _ := tunnel.ReadFrame(st)
			_ = json.Unmarshal(rb, &got)
			_, _ = io.ReadAll(tunnel.NewBodyReader(st))
			resp, _ := json.Marshal(tunnel.DialResponse{Status: 200})
			_ = tunnel.WriteFrame(st, resp)
			_ = tunnel.WriteBody(st, bytes.NewReader(nil))
		}()
		reg := NewRegistry()
		reg.Set("c1", &Session{mux: srv})
		ctrl := &fakeControl{userID: "u1", siteID: "s1", connID: "c1", upstream: "https://pam.lab/PasswordVault/", allow: true, sendPublicHost: on}
		p := &BrowserProxy{reg: reg, ctrl: ctrl, managerURL: "https://manager.example", audit: NewAuditQueue(100)}

		req := httptest.NewRequest(http.MethodPost, "https://pvwa.acme.test/PasswordVault/api/x", nil)
		req.Host = "pvwa.acme.test"
		req.Header.Set("Origin", "https://pvwa.acme.test")
		req.AddCookie(&http.Cookie{Name: "ca_session", Value: "tok"})
		p.ServeHTTP(httptest.NewRecorder(), req)
		<-done
		srv.Close()
		cli.Close()

		origin := ""
		for k, v := range got.Header {
			if http.CanonicalHeaderKey(k) == "Origin" && len(v) > 0 {
				origin = v[0]
			}
		}
		if on {
			if got.Host != "pvwa.acme.test" || origin != "https://pvwa.acme.test" {
				t.Errorf("on: host=%q origin=%q", got.Host, origin)
			}
		} else if got.Host != "" || origin != "https://pam.lab" {
			t.Errorf("off: host=%q origin=%q", got.Host, origin)
		}
	}
}
