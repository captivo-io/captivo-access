package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"io"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
	"github.com/kurtserdar/captivo-access/tunnel"
	"golang.org/x/crypto/ssh"
)

// fakeSSHConnector stands in for connector/sshproxy.go and the recording
// store: an "ssh" stream answers the sign-in and then serves a small shell
// (it echoes what is typed, except after a password prompt) and exec; a
// "recwrite" stream keeps the chunk.
type fakeSSHConnector struct {
	mu     sync.Mutex
	dials  []tunnel.SshDialRequest
	chunks map[string]*bytes.Buffer // by format
}

func (f *fakeSSHConnector) stream(t *testing.T) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if b := f.chunks[termFormat]; b != nil {
		return b.String()
	}
	return ""
}

func (f *fakeSSHConnector) keys() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if b := f.chunks["keys"]; b != nil {
		return b.String()
	}
	return ""
}

func newFakeSSHConnector(t *testing.T) (*Session, *fakeSSHConnector) {
	t.Helper()
	a, b := net.Pipe()
	dp, err := yamux.Client(a, nil)
	if err != nil {
		t.Fatal(err)
	}
	cn, err := yamux.Server(b, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dp.Close(); cn.Close() })
	f := &fakeSSHConnector{chunks: map[string]*bytes.Buffer{}}
	go func() {
		for {
			st, err := cn.AcceptStream()
			if err != nil {
				return
			}
			go f.serve(st)
		}
	}()
	s := &Session{mux: dp}
	s.SetTelemetry(&tunnel.Telemetry{Version: sshRecMinConnector})
	return s, f
}

func (f *fakeSSHConnector) serve(st *yamux.Stream) {
	defer st.Close()
	b, err := tunnel.ReadFrame(st)
	if err != nil {
		return
	}
	var peek struct{ Kind string }
	_ = json.Unmarshal(b, &peek)
	switch peek.Kind {
	case "recwrite":
		var req tunnel.RecWriteRequest
		_ = json.Unmarshal(b, &req)
		f.mu.Lock()
		if f.chunks[req.Format] == nil {
			f.chunks[req.Format] = &bytes.Buffer{}
		}
		f.chunks[req.Format].Write(req.Data)
		f.mu.Unlock()
		rb, _ := json.Marshal(tunnel.RecWriteResponse{Written: len(req.Data)})
		_ = tunnel.WriteFrame(st, rb)
	case "ssh":
		var req tunnel.SshDialRequest
		_ = json.Unmarshal(b, &req)
		f.mu.Lock()
		f.dials = append(f.dials, req)
		f.mu.Unlock()
		if req.PinnedHostKey != "" && req.PinnedHostKey != "SHA256:server" {
			rb, _ := json.Marshal(tunnel.SshDialResponse{Error: "changed", HostKey: "SHA256:server", HostKeyChanged: true})
			_ = tunnel.WriteFrame(st, rb)
			return
		}
		rb, _ := json.Marshal(tunnel.SshDialResponse{HostKey: "SHA256:server"})
		if tunnel.WriteFrame(st, rb) != nil {
			return
		}
		cfg := &ssh.ServerConfig{NoClientAuth: true}
		cfg.AddHostKey(testSigner())
		_, chans, reqs, err := ssh.NewServerConn(st, cfg)
		if err != nil {
			return
		}
		go ssh.DiscardRequests(reqs)
		for nc := range chans {
			ch, creqs, err := nc.Accept()
			if err != nil {
				continue
			}
			go fakeShell(ch, creqs)
		}
	}
}

var testSigner = sync.OnceValue(func() ssh.Signer {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	s, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		panic(err)
	}
	return s
})

func fakeShell(ch ssh.Channel, reqs <-chan *ssh.Request) {
	defer ch.Close()
	running := false
	for q := range reqs {
		switch q.Type {
		case "subsystem": // a file server that says what reached it
			if running {
				_ = q.Reply(false, nil)
				continue
			}
			running = true
			_ = q.Reply(true, nil)
			go func() {
				buf := make([]byte, 256)
				for {
					n, err := ch.Read(buf)
					if err != nil {
						return
					}
					_, _ = io.WriteString(ch.Stderr(), "got "+string(buf[:n]))
				}
			}()
		case "pty-req", "env", "window-change":
			_ = q.Reply(true, nil)
		case "exec":
			var p struct{ Command string }
			_ = ssh.Unmarshal(q.Payload, &p)
			if strings.HasSuffix(p.Command, "sftp-server") {
				_, _ = io.WriteString(ch.Stderr(), "said beside the files\n")
			}
			if running || p.Command == "not here" {
				_ = q.Reply(false, nil)
				continue
			}
			_ = q.Reply(true, nil)
			_, _ = io.WriteString(ch, "ran: "+p.Command+"\n")
			_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
			return
		case "shell":
			if running {
				_ = q.Reply(false, nil)
				continue
			}
			running = true
			_ = q.Reply(true, nil)
			go func() {
				_, _ = io.WriteString(ch, "ops@box:~$ ")
				var line []byte
				secret := false
				buf := make([]byte, 1)
				for {
					if _, err := ch.Read(buf); err != nil {
						return
					}
					c := buf[0]
					if c == 0x03 { // Ctrl-C: the line is dropped and the prompt comes back
						line, secret = nil, false
						_, _ = io.WriteString(ch, "^C\r\nops@box:~$ ")
						continue
					}
					if c == 0x10 { // Ctrl-P: the last command comes back from the history
						_, _ = io.WriteString(ch, strings.Repeat("\b", len(line))+"\x1b[Kmysql -pS3cret shop")
						line = []byte("mysql -pS3cret shop")
						continue
					}
					if c != '\r' {
						line = append(line, c)
						if !secret {
							_, _ = ch.Write(buf)
						}
						continue
					}
					_, _ = io.WriteString(ch, "\r\n")
					cmd := string(line)
					line = nil
					switch {
					case secret:
						secret = false
						_, _ = io.WriteString(ch, "done\r\nops@box:~$ ")
					case strings.HasPrefix(cmd, "sudo"):
						secret = true
						_, _ = io.WriteString(ch, "[sudo] password for ops: ")
					case cmd == "vim":
						_, _ = io.WriteString(ch, "\x1b[?1049h\x1b[HVIM SCREEN")
					case cmd == ":q":
						_, _ = io.WriteString(ch, "\x1b[?1049lops@box:~$ ")
					case cmd == "exit":
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
						ch.Close()
						return
					default:
						_, _ = io.WriteString(ch, "out of "+cmd+"\r\nops@box:~$ ")
					}
				}
			}()
		default:
			_ = q.Reply(false, nil)
		}
	}
}

type recRig struct {
	ctrl    *fakeSSHCtrl
	addr    string
	tickets *ticketStore
	hub     *SessionHub
	audit   *AuditQueue
	conn    *fakeSSHConnector
	key     ssh.Signer
	noted   chan string
	indexes chan string
}

func recordedJumpRig(t *testing.T, target sshTarget) *recRig {
	t.Helper()
	sess, fc := newFakeSSHConnector(t)
	r := &recRig{tickets: newTicketStore(), hub: NewSessionHub(), audit: NewAuditQueue(200), conn: fc, noted: make(chan string, 4), indexes: make(chan string, 200)}
	key, err := loadOrCreateHostKey(filepath.Join(t.TempDir(), "host_key"))
	if err != nil {
		t.Fatal(err)
	}
	r.key = key
	r.ctrl = &fakeSSHCtrl{allow: true, recorded: &target}
	d := sshJumpDeps{
		ctrl: r.ctrl, hub: r.hub, audit: r.audit, tickets: r.tickets, now: time.Now,
		dial: func(string, string) (net.Conn, error) {
			t.Error("a recorded session must not be relayed raw")
			return nil, io.EOF
		},
		rec: sshRecDeps{hostKey: key, session: func(string) *Session { return sess }, recIndex: func(_, _, _ string, body []byte) error {
			r.indexes <- string(body)
			return nil
		}},
		noteHostKey: func(_, fp string) { r.noted <- fp },
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go serveSSHJump(ln, d, sshServerConfig(d, key))
	r.addr = ln.Addr().String()
	addTicket(r.tickets, "k7f3q9wz2m4x")
	return r
}

// innerClient connects the way `ssh -J ticket@jump user@server` does.
func (r *recRig) innerClient(t *testing.T) (*ssh.Client, string, error) {
	t.Helper()
	jump, err := dialJump(r.addr, "k7f3q9wz2m4x")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { jump.Close() })
	conn, err := jump.Dial("tcp", "10.0.0.5:22")
	if err != nil {
		return nil, "", err
	}
	var banner string
	cc, chans, reqs, err := ssh.NewClientConn(conn, "10.0.0.5:22", &ssh.ClientConfig{
		User: "whoever",
		HostKeyCallback: func(_ string, _ net.Addr, k ssh.PublicKey) error {
			if ssh.FingerprintSHA256(k) != ssh.FingerprintSHA256(r.key.PublicKey()) {
				t.Errorf("inner host key is not the jump host's")
			}
			return nil
		},
		BannerCallback: func(m string) error { banner = m; return nil },
		Timeout:        5 * time.Second,
	})
	if err != nil {
		return nil, banner, err
	}
	return ssh.NewClient(cc, chans, reqs), banner, nil
}

func auditReasons(q *AuditQueue) []string {
	var out []string
	for _, e := range q.drain(1000) {
		out = append(out, e.Decision+" "+e.Method+" "+e.Reason)
	}
	return out
}

func TestRecordedSSHRecordsTheTerminalAndMasksThePassword(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, Keystrokes: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD", KeyID: "captivo:ana@acme.com"})
	c, banner, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(banner, "this session is recorded") || !strings.Contains(banner, "as ops") {
		t.Fatalf("banner %q", banner)
	}
	if fp := <-r.noted; fp != "SHA256:server" {
		t.Fatalf("noted %q", fp)
	}
	s, err := c.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RequestPty("xterm", 40, 120, ssh.TerminalModes{}); err != nil {
		t.Fatal(err)
	}
	in, _ := s.StdinPipe()
	var out bytes.Buffer
	var outMu sync.Mutex
	s.Stdout = writerFunc(func(p []byte) (int, error) { outMu.Lock(); defer outMu.Unlock(); return out.Write(p) })
	if err := s.Shell(); err != nil {
		t.Fatal(err)
	}
	if len(r.hub.List()) != 1 || !r.hub.List()[0].Recording || !r.hub.List()[0].Keystrokes {
		t.Fatalf("live session %+v", r.hub.List())
	}
	for _, line := range []string{"ls -la", "sudo systemctl restart nginx", "hunter2", "exit"} {
		_, _ = io.WriteString(in, line+"\r")
		time.Sleep(50 * time.Millisecond)
	}
	_ = s.Wait()
	outMu.Lock()
	shown := out.String()
	outMu.Unlock()
	if !strings.Contains(shown, "out of ls -la") || strings.Contains(shown, "hunter2") {
		t.Fatalf("terminal %q", shown)
	}

	// A command without a terminal, port forwarding and SFTP on the same connection.
	s2, _ := c.NewSession()
	got, err := s2.Output("uptime")
	if err != nil || string(got) != "ran: uptime\n" {
		t.Fatalf("exec %q %v", got, err)
	}
	if _, err := c.Dial("tcp", "127.0.0.1:5432"); err == nil || !strings.Contains(err.Error(), "port forwarding is off") {
		t.Fatalf("port forward: %v", err)
	}
	s3, _ := c.NewSession()
	if err := s3.RequestSubsystem("sftp"); err == nil {
		t.Fatal("sftp allowed while file transfer is off")
	}
	c.Close()

	waitFor(t, func() bool { return len(r.hub.List()) == 0 })
	waitFor(t, func() bool { return strings.Contains(r.conn.stream(t), "Session ended") })
	rec := r.conn.stream(t)
	lines := strings.Split(strings.TrimSpace(rec), "\n")
	var hdr map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &hdr); err != nil || hdr["version"] != float64(2) || hdr["width"] != float64(120) || hdr["height"] != float64(40) {
		t.Fatalf("header %s", lines[0])
	}
	for _, want := range []string{"out of ls -la", "[sudo] password for ops", `"m","$ uptime"`, "ran: uptime", "Port forwarding refused", "File transfer (SFTP) refused"} {
		if !strings.Contains(rec, want) {
			t.Errorf("recording lacks %q", want)
		}
	}
	if strings.Contains(rec, "hunter2") {
		t.Error("the password is in the recording")
	}
	keys := r.conn.keys()
	for _, want := range []string{`"text":"ls -la"`, `"text":"sudo systemctl restart nginx"`, `"masked":true`, `"text":"uptime"`} {
		if !strings.Contains(keys, want) {
			t.Errorf("keys lack %s: %s", want, keys)
		}
	}
	if strings.Contains(keys, "hunter2") {
		t.Error("the password is in the keystroke log")
	}
	if d := r.conn.dials[0]; d.Username != "ops" || d.Secret != "pw" || d.PinnedHostKey != "" || d.KeyID != "captivo:ana@acme.com" {
		t.Errorf("dial %+v", d)
	}
	reasons := strings.Join(auditReasons(r.audit), "|")
	for _, want := range []string{"ALLOW SSH session_open native_ssh_recorded", "DENY SSH native_ssh_port_forward", "DENY SSH native_ssh_sftp_off", "ALLOW SSH session_close"} {
		if !strings.Contains(reasons, want) {
			t.Errorf("audit lacks %q: %s", want, reasons)
		}
	}
	idx := <-r.indexes
	if !strings.Contains(idx, `"format":"term"`) || !strings.Contains(idx, `"protocol":"ssh"`) {
		t.Errorf("index %s", idx)
	}
}

// What the shell ran is logged when it is not what was typed.
func TestRecordedSSHLogsACommandFromTheHistory(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, Keystrokes: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD"})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	<-r.noted
	s, err := c.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RequestPty("xterm", 24, 80, ssh.TerminalModes{}); err != nil {
		t.Fatal(err)
	}
	in, _ := s.StdinPipe()
	s.Stdout = io.Discard
	if err := s.Shell(); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"uptime", "\r", "\x10", "\r", "exit", "\r"} {
		time.Sleep(80 * time.Millisecond)
		_, _ = io.WriteString(in, k)
	}
	_ = s.Wait()
	c.Close()
	waitFor(t, func() bool { return strings.Contains(r.conn.stream(t), "Session ended") })
	waitFor(t, func() bool { return strings.Contains(r.conn.keys(), `"ran":true`) })
	keys := r.conn.keys()
	if !strings.Contains(keys, `"text":"mysql -p•••• shop"`) || strings.Count(keys, "uptime") != 1 || strings.Contains(keys, "S3cret") {
		t.Errorf("keys %s", keys)
	}
}

// A deny list judges a command from the history by what the terminal shows.
func TestRecordedSSHRefusesADeniedCommandFromTheHistory(t *testing.T) {
	for _, burst := range []bool{false, true} { // Enter right behind the recall, in the same read
		r := recordedJumpRig(t, sshTarget{Record: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD", Commands: &CommandPolicy{Name: "db", Mode: "deny", Entries: []string{"mysql"}}})
		c, _, err := r.innerClient(t)
		if err != nil {
			t.Fatal(err)
		}
		<-r.noted
		s, err := c.NewSession()
		if err != nil {
			t.Fatal(err)
		}
		if err := s.RequestPty("xterm", 24, 80, ssh.TerminalModes{}); err != nil {
			t.Fatal(err)
		}
		in, _ := s.StdinPipe()
		var mu sync.Mutex
		var out bytes.Buffer
		s.Stdout = writerFunc(func(p []byte) (int, error) { mu.Lock(); defer mu.Unlock(); return out.Write(p) })
		if err := s.Shell(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(80 * time.Millisecond)
		keys := []string{"\x10", "\r", "uptime", "\r", "exit", "\r"}
		if burst {
			keys = []string{"\x10\r", "uptime\r", "exit\r"}
		}
		for _, k := range keys {
			_, _ = io.WriteString(in, k)
			time.Sleep(80 * time.Millisecond)
		}
		_ = s.Wait()
		c.Close()
		mu.Lock()
		shown := out.String()
		mu.Unlock()
		if strings.Contains(shown, "out of mysql") || !strings.Contains(shown, "out of uptime") || !strings.Contains(shown, "Command refused") {
			t.Errorf("burst %v: %q", burst, shown)
		}
	}
}

func TestRecordedSSHRefusesAChangedServerKey(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD", PinnedHostKey: "SHA256:before"})
	_, _, err := r.innerClient(t)
	if err == nil || !strings.Contains(err.Error(), "host key changed") {
		t.Fatalf("got %v", err)
	}
	if !strings.Contains(strings.Join(auditReasons(r.audit), "|"), "native_ssh_host_key_changed") {
		t.Error("no audit for the changed key")
	}
	select {
	case fp := <-r.noted:
		t.Fatalf("a changed key was kept: %s", fp)
	default:
	}
}

func TestRecordedSSHCarriesTheAdministratorAccountForElevation(t *testing.T) {
	target := sshTarget{
		rdpTarget: rdpTarget{Host: "10.0.0.5", Port: "22", ConnectorID: "c1", Candidates: []routeCandidate{{ID: "c1", ElevateSealed: "cv1:admin-seal"}}},
		Record:    true, FileTransfer: "none", Username: "deploy", Secret: "pw", SecretKind: "PASSWORD",
		Elevate: &elevateTarget{Username: "root", Kind: "PASSWORD"},
	}
	r := recordedJumpRig(t, target)
	if _, _, err := r.innerClient(t); err != nil {
		t.Fatal(err)
	}
	d := r.conn.dials[0]
	if d.Elevate == nil || d.Elevate.Username != "root" || d.Elevate.Sealed != "cv1:admin-seal" || d.Elevate.Host != "10.0.0.5" || d.Elevate.Port != "22" || d.Elevate.SecretKey {
		t.Fatalf("elevate %+v", d.Elevate)
	}
}

func TestRecordedSSHRefusesWhenTheConnectorHasNoAdministratorSeal(t *testing.T) {
	target := sshTarget{
		rdpTarget: rdpTarget{Host: "10.0.0.5", Port: "22", ConnectorID: "c1", Candidates: []routeCandidate{{ID: "c1"}}},
		Record:    true, FileTransfer: "none", Username: "deploy", Secret: "pw", SecretKind: "PASSWORD",
		Elevate: &elevateTarget{Username: "root", Kind: "PASSWORD"},
	}
	r := recordedJumpRig(t, target)
	if _, _, err := r.innerClient(t); err == nil {
		t.Fatal("a session that should be elevated must not open unelevated")
	}
	if len(r.conn.dials) != 0 {
		t.Fatalf("the connector was asked anyway: %+v", r.conn.dials)
	}
}

func TestElevateTargetBuildsTheConnectorsRequest(t *testing.T) {
	win := (&elevateTarget{Platform: "windows", Username: "Administrator", Kind: "PASSWORD"}).request("10.0.0.9", "3389", "alice", "cv1:seal", "")
	if win.Platform != "windows" || win.Host != "10.0.0.9" || win.Port != "3389" || win.Account != "alice" || win.Admin.Username != "Administrator" || win.Admin.Sealed != "cv1:seal" || win.Admin.Host != "10.0.0.9" || win.Admin.SecretKey {
		t.Fatalf("%+v", win)
	}
	named := (&elevateTarget{Platform: "windows", Username: "Administrator", Account: `CORP\bob`}).request("10.0.0.9", "3389", "bob", "cv1:s", "")
	if named.Account != `CORP\bob` {
		t.Fatalf("the full name the manager gives wins: %+v", named)
	}
	// An older manager names no platform: it meant Linux, and a key.
	lin := (&elevateTarget{Username: "root", Kind: "KEY"}).request("10.0.0.5", "22", "deploy", "cv1:s", "SHA256:pin")
	if lin.Platform != "linux" || !lin.Admin.SecretKey || lin.SSHHostKey != "SHA256:pin" {
		t.Fatalf("%+v", lin)
	}
}

func TestRecordedSSHEnforcesTheResourcesCommandList(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{
		Record: true, Keystrokes: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD",
		Commands: &CommandPolicy{Mode: "deny", Entries: []string{"rm", "shutdown"}, Name: "No destructive commands"},
	})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	// An exec request arrives whole, so the match is exact: refused before it reaches the server.
	s0, _ := c.NewSession()
	if out, err := s0.Output("rm -rf /var/lib/app"); err == nil || strings.Contains(string(out), "ran:") {
		t.Fatalf("a refused exec ran: %q %v", out, err)
	}
	s1, _ := c.NewSession()
	if got, err := s1.Output("uptime"); err != nil || string(got) != "ran: uptime\n" {
		t.Fatalf("an allowed exec: %q %v", got, err)
	}

	// A typed line: the refused one never reaches the shell, the others do.
	s, _ := c.NewSession()
	if err := s.RequestPty("xterm", 40, 120, ssh.TerminalModes{}); err != nil {
		t.Fatal(err)
	}
	in, _ := s.StdinPipe()
	var out bytes.Buffer
	var outMu sync.Mutex
	s.Stdout = writerFunc(func(p []byte) (int, error) { outMu.Lock(); defer outMu.Unlock(); return out.Write(p) })
	if err := s.Shell(); err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"ls", "rm -rf /", "pwd", "exit"} {
		_, _ = io.WriteString(in, line+"\r")
		time.Sleep(80 * time.Millisecond)
	}
	_ = s.Wait()
	outMu.Lock()
	shown := out.String()
	outMu.Unlock()
	if !strings.Contains(shown, "out of ls") || !strings.Contains(shown, "out of pwd") {
		t.Fatalf("the allowed lines did not run: %q", shown)
	}
	if strings.Contains(shown, "out of rm -rf /") {
		t.Fatalf("the refused line ran: %q", shown)
	}
	if !strings.Contains(shown, "Command refused (rm is on the deny list)") {
		t.Fatalf("the user was not told: %q", shown)
	}
	c.Close()
	waitFor(t, func() bool { return len(r.hub.List()) == 0 })
	reasons := strings.Join(auditReasons(r.audit), "|")
	if strings.Count(reasons, "DENY SSH native_ssh_command_denied") < 2 {
		t.Errorf("audit lacks the two refusals: %s", reasons)
	}
	waitFor(t, func() bool { return strings.Contains(r.conn.stream(t), "Session ended") })
	if rec := r.conn.stream(t); !strings.Contains(rec, "Command refused") {
		t.Errorf("the recording does not say a command was refused")
	}
}

// While someone else has control (or a moderator is missing), nothing the user
// starts reaches the server; it goes on when they may act again.
func TestRecordedSSHHoldsCommandsWhileInputIsPaused(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, Keystrokes: true, FileTransfer: "allow", Username: "ops", Secret: "pw", SecretKind: "PASSWORD"})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(r.hub.List()) == 1 })
	ls := r.hub.Get(r.hub.List()[0].SessionID)
	setOwner := func(o string) { ls.mu.Lock(); ls.controlOwner = o; ls.mu.Unlock() }

	setOwner("admin-1")
	s, _ := c.NewSession()
	type result struct {
		out string
		err error
	}
	got := make(chan result, 1)
	go func() { b, err := s.Output("uptime"); got <- result{string(b), err} }()
	select {
	case g := <-got:
		t.Fatalf("ran while input was paused: %+v", g)
	case <-time.After(400 * time.Millisecond):
	}
	setOwner("")
	select {
	case g := <-got:
		if g.err != nil || g.out != "ran: uptime\n" {
			t.Fatalf("after the pause: %+v", g)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the command did not go on")
	}

	// A shell without a terminal: what a script sends waits too, and is not lost.
	sh, _ := c.NewSession()
	in, _ := sh.StdinPipe()
	var out bytes.Buffer
	var outMu sync.Mutex
	sh.Stdout = writerFunc(func(p []byte) (int, error) { outMu.Lock(); defer outMu.Unlock(); return out.Write(p) })
	shown := func() string { outMu.Lock(); defer outMu.Unlock(); return out.String() }
	if err := sh.Shell(); err != nil {
		t.Fatal(err)
	}
	setOwner("admin-1")
	_, _ = io.WriteString(in, "pwd\r")
	time.Sleep(300 * time.Millisecond)
	if strings.Contains(shown(), "out of pwd") {
		t.Fatal("a script's line ran while input was paused")
	}
	setOwner("")
	waitFor(t, func() bool { return strings.Contains(shown(), "out of pwd") })
	c.Close()
}

// sftp -s starts the same server as a command: the file rule holds there too.
func TestRecordedSSHTreatsAnSftpServerStartedByNameAsFileTransfer(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD"})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := c.NewSession()
	if out, err := s.Output("sudo -n /usr/lib/openssh/sftp-server -e"); err == nil || strings.Contains(string(out), "ran:") {
		t.Fatalf("the file server ran: %q %v", out, err)
	}
	if reasons := strings.Join(auditReasons(r.audit), "|"); !strings.Contains(reasons, "native_ssh_sftp_off") {
		t.Errorf("audit lacks the refusal: %s", reasons)
	}
}

// rawChannel opens a session channel without the client library's rule of one
// start per session: a client of somebody's own need not keep it.
func rawChannel(t *testing.T, c *ssh.Client) (ssh.Channel, func() string) {
	t.Helper()
	ch, reqs, err := c.OpenChannel("session", nil)
	if err != nil {
		t.Fatal(err)
	}
	go ssh.DiscardRequests(reqs)
	var mu sync.Mutex
	var out bytes.Buffer
	w := writerFunc(func(p []byte) (int, error) { mu.Lock(); defer mu.Unlock(); return out.Write(p) })
	go func() { _, _ = io.Copy(w, ch) }()
	go func() { _, _ = io.Copy(w, ch.Stderr()) }()
	return ch, func() string { mu.Lock(); defer mu.Unlock(); return out.String() }
}

// Asking for a second shell in the middle of a line must not make the command
// list forget the half it has seen.
func TestRecordedSSHKeepsTheCommandListThroughASecondStart(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{
		Record: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD",
		Commands: &CommandPolicy{Mode: "deny", Entries: []string{"rm"}},
	})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	ch, shown := rawChannel(t, c)
	if ok, err := ch.SendRequest("shell", true, nil); !ok || err != nil {
		t.Fatalf("shell: %v %v", ok, err)
	}
	waitFor(t, func() bool { return strings.Contains(shown(), "$ ") })
	_, _ = io.WriteString(ch, "rm -rf")
	waitFor(t, func() bool { return strings.Contains(shown(), "rm -rf") })
	for _, again := range []string{"shell", "exec", "subsystem"} {
		if ok, _ := ch.SendRequest(again, true, ssh.Marshal(struct{ S string }{"sftp"})); ok {
			t.Fatalf("a second start (%s) was accepted", again)
		}
	}
	_, _ = io.WriteString(ch, " /\r")
	waitFor(t, func() bool { return strings.Contains(shown(), "Command refused") })
	if strings.Contains(shown(), "out of rm") {
		t.Fatalf("the refused line ran: %q", shown())
	}
	_, _ = io.WriteString(ch, "pwd\r")
	waitFor(t, func() bool { return strings.Contains(shown(), "out of pwd") })
	c.Close()
}

// A start the server refuses says nothing about the next one: a file transfer
// after it still goes through the file rule.
func TestRecordedSSHJudgesAFileTransferAfterARefusedStart(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, FileTransfer: "no_upload", Username: "ops", Secret: "pw", SecretKind: "PASSWORD"})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	ch, shown := rawChannel(t, c)
	if ok, _ := ch.SendRequest("exec", true, ssh.Marshal(struct{ S string }{"not here"})); ok {
		t.Fatal("the server refuses this one")
	}
	if ok, err := ch.SendRequest("subsystem", true, ssh.Marshal(struct{ S string }{"sftp"})); !ok || err != nil {
		t.Fatalf("sftp after a refused start: %v %v", ok, err)
	}
	// SSH_FXP_INIT, then SSH_FXP_OPEN of "secret.txt" for writing.
	_, _ = ch.Write([]byte{0, 0, 0, 5, 1, 0, 0, 0, 3})
	waitFor(t, func() bool { return strings.Contains(shown(), "got ") })
	open := append([]byte{3, 0, 0, 0, 1, 0, 0, 0, 10}, "secret.txt"...)
	open = append(open, 0, 0, 0, 0x1A, 0, 0, 0, 0)
	_, _ = ch.Write(append([]byte{0, 0, 0, byte(len(open))}, open...))
	waitFor(t, func() bool {
		return strings.Contains(r.conn.stream(t), "secret.txt") || strings.Contains(shown(), "got \x00\x00\x00\x1b")
	})
	if strings.Contains(shown(), "secret.txt") {
		t.Fatalf("an upload the rule forbids reached the server: %q", shown())
	}

	// A channel on which nothing ever started ends on both sides.
	idle, _ := rawChannel(t, c)
	_, _ = idle.SendRequest("exec", true, ssh.Marshal(struct{ S string }{"not here"}))
	idle.Close()
	ch.Close()
	c.Close()
	waitFor(t, func() bool { return len(r.hub.List()) == 0 })

}

func TestRefusedTextNamesTheVault(t *testing.T) {
	saved := "the server refused the saved account; an admin can enter its password or key again"
	if got := refusedText(saved, ""); got != saved {
		t.Fatal(got)
	}
	if got := refusedText(saved, "CyberArk"); !strings.Contains(got, "came from CyberArk") || strings.Contains(got, "enter its password") {
		t.Fatal(got)
	}
	if got := refusedText("the server can't be reached from its connector", "CyberArk"); strings.Contains(got, "CyberArk") {
		t.Fatal(got)
	}
}
