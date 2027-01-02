package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
	"golang.org/x/crypto/ssh"
)

// Recorded native SSH. On a resource whose sessions are recorded, the jump
// host does not relay the user's SSH connection to the server; it ends it
// here, speaking SSH to the user's client with the jump host's own key, and
// carries the session to the connector, which signs in to the server with the
// saved account (connector/sshproxy.go). In between it sees the session:
//
//   - the terminal is recorded (sshrec_term.go) and, where keystrokes are
//     logged, the typed lines too;
//   - file transfer follows the resource's rule: SFTP is read packet by packet
//     (sshrec_sftp.go), scp and rsync are allowed or refused as a whole, and
//     every transfer is in the audit log;
//   - what can't be recorded is refused: port forwarding (-L, -R, -D), agent
//     and X11 forwarding.
//
// The user signs in to nothing on this hop: the ticket in the jump user name
// already said who they are. The server sees the saved account, whatever user
// name the command gave.

const sshRecHandshakeLimit = 30 * time.Second

// sshRecMinConnector is the first connector release that serves Kind "ssh".
const sshRecMinConnector = "2.49.0"

type sshRecDeps struct {
	hostKey  ssh.Signer
	session  func(connectorID string) *Session
	recIndex func(userID, siteID, host string, body []byte) error
}

// openConnectorSSH asks the connector to sign in and returns the SSH
// connection it then serves on the stream.
func openConnectorSSH(s *Session, target sshTarget, sealed, elevateSealed string) (*ssh.Client, tunnel.SshDialResponse, error) {
	if s == nil || s.mux == nil {
		return nil, tunnel.SshDialResponse{}, errors.New("the connector is offline")
	}
	st, err := s.mux.Open()
	if err != nil {
		return nil, tunnel.SshDialResponse{}, err
	}
	req := tunnel.SshDialRequest{
		Kind: "ssh", Host: target.Host, Port: target.Port, Username: target.Username,
		Sealed: sealed, SecretKind: target.SecretKind, PinnedHostKey: target.PinnedHostKey, KeyID: target.KeyID,
	}
	if sealed == "" {
		req.Secret = target.Secret
	}
	if target.Elevate != nil && elevateSealed != "" {
		req.Elevate = &tunnel.RotateReconcile{Host: target.Host, Port: target.Port, Username: target.Elevate.Username, Sealed: elevateSealed, SecretKey: target.Elevate.Kind == "KEY"}
	}
	b, _ := json.Marshal(req)
	_ = st.SetDeadline(time.Now().Add(sshRecHandshakeLimit))
	if err := tunnel.WriteFrame(st, b); err != nil {
		st.Close()
		return nil, tunnel.SshDialResponse{}, err
	}
	rb, err := tunnel.ReadFrame(st)
	if err != nil {
		st.Close()
		return nil, tunnel.SshDialResponse{}, err
	}
	var resp tunnel.SshDialResponse
	if err := json.Unmarshal(rb, &resp); err != nil {
		st.Close()
		return nil, resp, err
	}
	if resp.Error != "" {
		st.Close()
		return nil, resp, errors.New(resp.Error)
	}
	cc, chans, reqs, err := ssh.NewClientConn(st, "connector", &ssh.ClientConfig{
		User: "captivo",
		// The stream is the connector's own authenticated tunnel; its SSH key
		// is made per process and proves nothing more.
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), // #nosec G106 -- see above
		Timeout:         sshRecHandshakeLimit,
	})
	if err != nil {
		st.Close()
		return nil, resp, err
	}
	_ = st.SetDeadline(time.Time{})
	return ssh.NewClient(cc, chans, reqs), resp, nil
}

// refusedText corrects the connector's words for a refused account whose
// password is not saved in Captivo: entering it again there would not help.
func refusedText(msg, vault string) string {
	if vault == "" || !strings.HasPrefix(msg, "the server refused the saved account") {
		return msg
	}
	return "the server refused the password that came from " + vault + "; either the one in " + vault + " is not the account's present password, or the server does not let this account sign in with a password"
}

// recorded serves one jump (a direct-tcpip channel) on a recorded resource.
func (j *sshJumpConn) recorded(nc ssh.NewChannel, target sshTarget) {
	tk := j.tk
	s := j.d.rec.session(target.ConnectorID)
	if s == nil || !connectorAtLeast(s, sshRecMinConnector) {
		log.Printf("ssh jump: site=%s connector %s can't carry a recorded session", tk.SiteID, target.ConnectorID)
		j.auditDeny("native_ssh_connector_outdated")
		_ = nc.Reject(ssh.ConnectionFailed, "this resource's connector must be updated to "+sshRecMinConnector+" for recorded SSH")
		return
	}
	sealed, elevateSealed := "", ""
	for _, c := range target.Candidates {
		if c.ID == target.ConnectorID {
			sealed, elevateSealed = c.SealedSecret, c.ElevateSealed
		}
	}
	if target.Elevate != nil && elevateSealed == "" {
		j.auditDeny("native_ssh_elevation_unavailable")
		_ = nc.Reject(ssh.ConnectionFailed, "this resource gives administrator rights during sessions, and its connector has no copy of the administrator account; an admin must enter it again")
		return
	}
	client, resp, err := openConnectorSSH(s, target, sealed, elevateSealed)
	if resp.HostKey != "" && target.PinnedHostKey == "" && !resp.HostKeyChanged && j.d.noteHostKey != nil {
		go j.d.noteHostKey(tk.SiteID, resp.HostKey)
	}
	if err != nil {
		log.Printf("ssh jump: site=%s user=%s recorded sign-in via %s failed: %v", tk.SiteID, tk.UserID, target.ConnectorID, err)
		if resp.HostKeyChanged {
			j.auditDeny("native_ssh_host_key_changed")
			_ = nc.Reject(ssh.Prohibited, "the server's SSH host key changed since Captivo first connected to it ("+resp.HostKey+"); an admin must confirm the new key on the resource")
			return
		}
		j.auditDeny("native_ssh_sign_in_failed")
		msg := resp.Error
		if msg == "" {
			msg = "the server can't be reached from its connector"
		}
		_ = nc.Reject(ssh.ConnectionFailed, refusedText(msg, target.VaultName))
		return
	}
	defer client.Close()
	ch, chReqs, err := nc.Accept()
	if err != nil {
		return
	}
	go ssh.DiscardRequests(chReqs)

	cfg := &ssh.ServerConfig{
		ServerVersion: "SSH-2.0-CaptivoAccess",
		NoClientAuth:  true,
		BannerCallback: func(ssh.ConnMetadata) string {
			b := fmt.Sprintf("Captivo Access: this session is recorded. You are signed in to %s as %s.\r\n", target.SiteName, target.Username)
			if resp.Elevated {
				b += "You have administrator rights (sudo) for this session only.\r\n"
			}
			if target.Moderation.ID != "" {
				b += "A moderator watches this session. Your typing is paused until they are watching.\r\n"
			}
			return b
		},
	}
	cfg.AddHostKey(j.d.rec.hostKey)
	conn := &channelConn{Channel: ch}
	timer := time.AfterFunc(sshRecHandshakeLimit, func() { ch.Close() })
	sc, chans, reqs, err := ssh.NewServerConn(conn, cfg)
	timer.Stop()
	if err != nil {
		ch.Close()
		return
	}
	defer sc.Close()

	start := j.d.now()
	sess := &sshRecSession{j: j, target: target, client: client, start: start, id: newSessionID()}
	sess.begin(s)
	go func() {
		_ = client.Wait()
		sc.Close()
	}()
	go sess.globalRequests(reqs)
	var wg sync.WaitGroup
	for c := range chans {
		wg.Add(1)
		go func(c ssh.NewChannel) {
			defer wg.Done()
			sess.channel(c)
		}(c)
	}
	client.Close()
	wg.Wait()
	sess.end()
}

type sshRecSession struct {
	j      *sshJumpConn
	target sshTarget
	client *ssh.Client
	start  time.Time
	id     string

	ls   *liveSession
	term *termRecorder
	keys *keyWriter
	live *termLive

	mu         sync.Mutex
	controlWho string // who holds control (watcher.who); "" when the user does
	down       int64
	refusedFw  bool
	closers    []func()
	chans      map[*sshRecChannel]struct{}
	lastNotice time.Time // of "an admin is watching"
}

func (r *sshRecSession) begin(s *Session) {
	j, t := r.j, r.target
	r.closers = append(r.closers, func() { r.client.Close() })
	r.live = newTermLive()
	r.chans = map[*sshRecChannel]struct{}{}
	if j.d.hub != nil {
		r.ls = j.registerNative(r.id, "ssh", t.Host, r.start, t.ConnectorID)
		r.ls.SetCapture(true, t.Keystrokes)
		r.ls.setTerm(r.live, r.notify)
		r.ls.setTakeover(r.adminInput, r.controlChanged)
		j.d.hub.clearEnded(j.tk.UserID, j.tk.SiteID)
		j.d.hub.SetCloser(r.id, func() { r.client.Close() })
		if t.Moderation.ID != "" {
			j.d.hub.Moderate(r.ls, t.Moderation, func() {
				log.Printf("ssh jump: session %s site=%s ended, no moderator came back", r.id, j.tk.SiteID)
				j.auditDeny("session_end_policy " + endModeratorLeft)
			})
		}
	}
	key := newRecordingKey(j.tk.SiteID, j.tk.UserID)
	send := func(req tunnel.RecWriteRequest) (int, error) {
		return writeRecChunk(j.d.rec.session(t.ConnectorID), req)
	}
	r.term = newTermRecorder(send,
		&recIndexReporter{send: j.d.rec.recIndex, userID: j.tk.UserID, siteID: j.tk.SiteID, host: t.Host, format: termFormat, proto: "ssh", connectorID: t.ConnectorID},
		func() { notifyRecDone(j.d.rec.session(t.ConnectorID), j.tk.TenantID, key) },
		j.tk.TenantID, key, j.tk.SiteID, r.start)
	if t.Keystrokes {
		r.keys = newKeyWriter(send, j.tk.TenantID, key)
	}
	j.auditEvent("ALLOW", "session_open native_ssh_recorded", t.Host)
	log.Printf("ssh jump: site=%s user=%s recorded session id=%s via %s", j.tk.SiteID, j.tk.UserID, r.id, t.ConnectorID)
}

func (r *sshRecSession) end() {
	j := r.j
	if j.d.hub != nil {
		j.d.hub.Remove(r.id)
	}
	r.live.end()
	r.term.marker("Session ended")
	r.keys.flush()
	r.term.stop()
	dur := compactDur(j.d.now().Sub(r.start))
	r.mu.Lock()
	down := r.down
	r.mu.Unlock()
	j.auditClose(dur, r.target.Host, down)
	log.Printf("ssh jump: site=%s user=%s recorded session %s closed after %s", j.tk.SiteID, j.tk.UserID, r.id, dur)
}

// adminInput writes what an admin who took control typed into one of the
// user's terminals ({"t":"i","ch":N,"d":"..."} from the live viewer). It is
// logged as the admin's, apart from the user's lines, and held to the
// resource's command list like them.
func (r *sshRecSession) adminInput(msg []byte) {
	var in struct {
		T  string `json:"t"`
		Ch int    `json:"ch"`
		D  string `json:"d"`
	}
	if json.Unmarshal(msg, &in) != nil || in.T != "i" || in.D == "" {
		return
	}
	r.mu.Lock()
	var target *sshRecChannel
	for c := range r.chans {
		c.mu.Lock()
		if c.num == in.Ch && c.kind == chanTerminal && c.pty {
			target = c
		}
		c.mu.Unlock()
	}
	r.mu.Unlock()
	if target == nil {
		return
	}
	// The command list is the resource's, whoever types; and the line the user gets back is the one it judged.
	r.mu.Lock()
	by := byOf(r.controlWho)
	r.mu.Unlock()
	target.mu.Lock()
	var evs []keyEvent
	if target.admin != nil {
		evs = target.admin.typed([]byte(in.D), r.j.d.now())
	}
	target.mu.Unlock()
	if target.pass([]byte(in.D), true, by) != nil {
		return
	}
	for i := range evs {
		evs[i].By = by
	}
	if len(evs) > 0 {
		if r.keys != nil {
			r.keys.post(evs)
		}
		r.ls.keyEvents(evs)
	}
}

// controlChanged tells the user, in their terminals, that an admin (or an
// invited guest) took control -- their typing is paused -- or gave it back.
func (r *sshRecSession) controlChanged(taken bool, who string) {
	r.mu.Lock()
	r.controlWho = who
	r.mu.Unlock()
	if taken {
		r.notify(who+" has taken control of this session. Your typing is paused until it is given back.", false)
	} else {
		r.notify("Control of this session is back with you.", false)
	}
}

// notify writes a line from Captivo into each of the user's terminals: that an
// admin started watching (watch, said once a minute at most) or an admin's
// message. A terminal running a full-screen program gets it when that ends.
func (r *sshRecSession) notify(text string, watch bool) string {
	r.mu.Lock()
	if watch {
		if now := time.Now(); now.Sub(r.lastNotice) < watchNoticeQuiet {
			r.mu.Unlock()
			return noticeShown
		} else {
			r.lastNotice = now
		}
	}
	terms := make([]*sshRecChannel, 0, len(r.chans))
	for c := range r.chans {
		if c.isTerminal() {
			terms = append(terms, c)
		}
	}
	r.mu.Unlock()
	res := noticeNone
	for _, c := range terms {
		if c.notice(text) {
			res = noticeShown
		} else if res == noticeNone {
			res = noticeQueued
		}
	}
	return res
}

func (r *sshRecSession) liveEvent(typ, text string) {
	if r.ls != nil {
		r.ls.event(typ, text)
	}
}

// globalRequests: keepalives are answered, remote forwarding is refused.
func (r *sshRecSession) globalRequests(reqs <-chan *ssh.Request) {
	for q := range reqs {
		switch q.Type {
		case "keepalive@openssh.com":
			_ = q.Reply(true, nil)
		case "tcpip-forward", "streamlocal-forward@openssh.com":
			r.refuse("Remote port forwarding refused: this session is recorded")
			_ = q.Reply(false, nil)
		default:
			_ = q.Reply(false, nil)
		}
	}
}

func (r *sshRecSession) refuse(text string) {
	r.mu.Lock()
	first := !r.refusedFw
	r.refusedFw = true
	r.mu.Unlock()
	r.term.marker(text)
	if first {
		r.liveEvent("text", text)
	}
}

func (r *sshRecSession) channel(nc ssh.NewChannel) {
	switch nc.ChannelType() {
	case "session":
	case "direct-tcpip", "direct-streamlocal@openssh.com":
		r.refuse("Port forwarding refused: this session is recorded")
		r.j.enqueue("DENY", "native_ssh_port_forward", r.target.Host, 0)
		_ = nc.Reject(ssh.Prohibited, "port forwarding is off: this session is recorded by Captivo Access")
		return
	default:
		_ = nc.Reject(ssh.UnknownChannelType, "not allowed on a recorded session")
		return
	}
	tch, treqs, err := r.client.OpenChannel("session", nc.ExtraData())
	if err != nil {
		var oe *ssh.OpenChannelError
		if errors.As(err, &oe) {
			_ = nc.Reject(oe.Reason, oe.Message)
		} else {
			_ = nc.Reject(ssh.ConnectionFailed, "the server closed the connection")
		}
		return
	}
	ch, creqs, err := nc.Accept()
	if err != nil {
		tch.Close()
		return
	}
	c := &sshRecChannel{r: r, user: ch, server: tch, started: make(chan struct{}), gone: make(chan struct{})}
	r.mu.Lock()
	r.chans[c] = struct{}{}
	r.mu.Unlock()
	c.run(creqs, treqs)
	r.mu.Lock()
	delete(r.chans, c)
	r.mu.Unlock()
}

// What a session channel turned out to be.
const (
	chanUnknown = iota
	chanTerminal
	chanExec
	chanSftp
	chanTransfer
)

type sshRecChannel struct {
	r            *sshRecSession
	user, server ssh.Channel

	mu      sync.Mutex
	kind    int
	pty     bool
	num     int
	cols    int
	rows    int
	notices []string
	command string
	upload  bool
	out     utf8Stream
	errOut  utf8Stream
	lines   *lineObserver
	admin   *lineObserver // what an admin who took control typed (takeover)
	ran     *termLines    // what the shell ran, read off the terminal
	keyAt   time.Time     // when typed input last went to the server
	shownAt time.Time     // when the terminal last showed something
	cmds    *cmdGate      // the resource's command list on a typed shell line (cmdgate.go); nil: none
	gate    *sftpGate
	moved   int64 // scp / rsync bytes
	started chan struct{}
	gone    chan struct{} // closed when the channel has ended
	once    sync.Once
	writeMu sync.Mutex
	running bool       // the server took a start request; only userRequests uses it
	startMu sync.Mutex // held from a start request's way to the server until begin
}

// run carries the channel. Data flows once the user's client asked for a
// shell, a command or a subsystem and it was allowed.
func (c *sshRecChannel) run(creqs <-chan *ssh.Request, treqs <-chan *ssh.Request) {
	reqsDone := make(chan struct{})
	go func() {
		forwardChannelReqs(treqs, c.user)
		close(reqsDone)
	}()
	go func() {
		c.userRequests(creqs)
		// The user's side is closed and nothing was ever started: no pump would
		// tell the server.
		if !c.running {
			c.server.Close()
		}
	}()

	go func() {
		<-c.started
		c.pumpUp()
	}()
	var out sync.WaitGroup
	out.Add(2)
	go func() { defer out.Done(); <-c.started; c.pumpDown(false) }()
	go func() { defer out.Done(); <-c.started; c.pumpDown(true) }()
	go func() {
		// A channel closed before it started anything still has to end.
		<-reqsDone
		// A short command can be over before its reply is passed on: that comes first.
		c.startMu.Lock()
		defer c.startMu.Unlock()
		c.begin(chanUnknown)
	}()
	out.Wait()
	close(c.gone)
	_ = c.user.CloseWrite()
	select {
	case <-reqsDone:
	case <-time.After(2 * time.Second):
	}
	c.user.Close()
	c.server.Close()
	c.finish()
}

// inputHeld: someone else has control, or a moderated session's moderator isn't
// watching, so nothing the user starts or sends may reach the server.
func (c *sshRecChannel) inputHeld() bool { return c.r.ls != nil && !c.r.ls.vendorInputAllowed() }

// awaitInput holds a command, a file transfer or a program's input back until
// the user may act again; false when the channel ended first. (What is typed at
// a terminal meanwhile is dropped instead: pumpUp.)
func (c *sshRecChannel) awaitInput() bool {
	for c.inputHeld() {
		select {
		case <-c.gone:
			return false
		case <-time.After(100 * time.Millisecond):
		}
	}
	return true
}

// awaitStart is awaitInput for something the user asks to start: they are told why it waits.
func (c *sshRecChannel) awaitStart(what string) bool {
	if c.inputHeld() {
		c.r.term.marker(what + " held: the user's input is paused")
		_, _ = io.WriteString(c.user.Stderr(), "Captivo Access: input is paused (the moderator is not watching yet, or someone else has control); this continues when you may type again.\r\n")
	}
	return c.awaitInput()
}

func (c *sshRecChannel) begin(kind int) {
	c.once.Do(func() {
		c.mu.Lock()
		if c.kind == chanUnknown {
			c.kind = kind
		}
		c.mu.Unlock()
		close(c.started)
	})
}

func forwardChannelReqs(in <-chan *ssh.Request, out ssh.Channel) {
	for q := range in {
		ok, err := out.SendRequest(q.Type, q.WantReply, q.Payload)
		if q.WantReply {
			_ = q.Reply(ok && err == nil, nil)
		}
	}
}

// forwardStart passes a start request on and always asks the server whether it
// took it, whatever the user's client asked for: what may follow depends on it.
func (c *sshRecChannel) forwardStart(q *ssh.Request) bool {
	ok, err := c.server.SendRequest(q.Type, true, q.Payload)
	ok = ok && err == nil
	if q.WantReply {
		_ = q.Reply(ok, nil)
	}
	return ok
}

func (c *sshRecChannel) forward(q *ssh.Request) bool {
	ok, err := c.server.SendRequest(q.Type, q.WantReply, q.Payload)
	ok = ok && err == nil
	if q.WantReply {
		_ = q.Reply(ok, nil)
	}
	return ok
}

// start passes a shell, command or subsystem request on, then lets data flow.
// A request the server refuses leaves the channel as it was: the client may ask
// for something else, and that is then judged and recorded as what it is.
func (c *sshRecChannel) start(q *ssh.Request, kind int, marker string) {
	c.startMu.Lock()
	defer c.startMu.Unlock()
	if !c.forwardStart(q) {
		c.mu.Lock()
		num := c.num
		c.num, c.command, c.upload = 0, "", false
		c.cmds, c.lines, c.admin, c.ran, c.gate = nil, nil, nil, nil, nil
		c.mu.Unlock()
		if kind == chanTerminal || kind == chanExec {
			c.r.live.closeTerm(num)
		}
		c.r.term.marker("The server refused the last request")
		return
	}
	c.running = true
	if marker != "" {
		c.r.term.marker(marker)
	}
	c.begin(kind)
}

func (c *sshRecChannel) deny(q *ssh.Request, msg string) {
	if msg != "" {
		_, _ = io.WriteString(c.user.Stderr(), "Captivo Access: "+msg+"\r\n")
	}
	if q.WantReply {
		_ = q.Reply(false, nil)
	}
}

func (c *sshRecChannel) userRequests(creqs <-chan *ssh.Request) {
	r := c.r
	for q := range creqs {
		// One channel runs one thing (RFC 4254, 6.5). The gates below are set up
		// for it: a second request must not put fresh ones in the place of those
		// that already hold half a line.
		if c.running && (q.Type == "shell" || q.Type == "exec" || q.Type == "subsystem") {
			c.deny(q, "")
			continue
		}
		switch q.Type {
		case "pty-req":
			var p struct {
				Term                      string
				Cols, Rows, Width, Height uint32
				Modes                     string
			}
			if ssh.Unmarshal(q.Payload, &p) == nil {
				r.term.size(int(p.Cols), int(p.Rows))
			}
			c.mu.Lock()
			c.pty = true
			c.cols, c.rows = int(p.Cols), int(p.Rows)
			c.mu.Unlock()
			c.forward(q)
		case "window-change":
			var p struct{ Cols, Rows, Width, Height uint32 }
			if ssh.Unmarshal(q.Payload, &p) == nil {
				r.term.size(int(p.Cols), int(p.Rows))
				c.mu.Lock()
				c.cols, c.rows = int(p.Cols), int(p.Rows)
				num := c.num
				c.ran.resize(c.cols, c.rows)
				c.mu.Unlock()
				r.live.resize(num, int(p.Cols), int(p.Rows))
			}
			c.forward(q)
		case "env", "signal", "break", "eow@openssh.com", "keepalive@openssh.com":
			c.forward(q)
		case "shell":
			c.mu.Lock()
			c.num = r.term.opened()
			if r.target.Commands.Active() {
				c.cmds = newCmdGate(r.target.Commands)
			}
			if r.keys != nil || r.ls != nil {
				c.lines = &lineObserver{start: r.start}
				c.admin = &lineObserver{start: r.start}
			}
			if c.lines != nil || c.cmds != nil {
				c.ran = newTermLines(r.start, c.cols, c.rows, r.j.d.now)
			}
			num, cols, rows := c.num, c.cols, c.rows
			c.mu.Unlock()
			r.live.open(num, "Terminal", cols, rows)
			c.start(q, chanTerminal, "Shell opened")
		case "exec":
			var p struct{ Command string }
			_ = ssh.Unmarshal(q.Payload, &p)
			c.exec(q, p.Command)
		case "subsystem":
			var p struct{ Name string }
			_ = ssh.Unmarshal(q.Payload, &p)
			if p.Name != "sftp" {
				c.deny(q, "the "+p.Name+" subsystem is not allowed on a recorded session")
				continue
			}
			c.sftp(q, "")
		case "x11-req":
			r.refuse("X11 forwarding refused: this session is recorded")
			c.deny(q, "")
		case "auth-agent-req@openssh.com":
			r.refuse("Agent forwarding refused: this session is recorded")
			c.deny(q, "")
		default:
			c.deny(q, "")
		}
	}
}

// sftp starts a file transfer whose every packet the resource's rule decides on.
// command is set when it was asked for as one, not as the subsystem.
func (c *sshRecChannel) sftp(q *ssh.Request, command string) {
	r := c.r
	mode := r.target.FileTransfer
	if mode == "" || mode == "none" {
		r.term.marker("File transfer (SFTP) refused: off for this resource")
		r.j.enqueue("DENY", "native_ssh_sftp_off", r.target.Host, 0)
		c.deny(q, "file transfer is off for this resource")
		return
	}
	if !c.awaitStart("File transfer (SFTP)") {
		return
	}
	c.mu.Lock()
	c.gate = newSftpGate(mode, c.writeUserPacket, c.transferDone, c.sftpChange)
	c.mu.Unlock()
	what := "File transfer (SFTP) started"
	if command != "" {
		what += ": " + command
	}
	c.start(q, chanSftp, what)
}

func (c *sshRecChannel) exec(q *ssh.Request, command string) {
	r := c.r
	// The resource's command list: a whole command arrives here, so this match is exact.
	if ok, why := r.target.Commands.Check(command); !ok {
		r.term.marker("Command refused: " + why)
		r.j.enqueue("DENY", "native_ssh_command_denied", r.target.Host, 0)
		c.deny(q, "Captivo Access: command refused ("+why+")")
		return
	}
	kind, upload := classifyTransfer(command)
	switch kind {
	case sftpTransferCmd:
		c.sftp(q, command)
		return
	case mixedTransferCmd:
		r.term.marker("Command refused: a file transfer has to be a command of its own: " + command)
		r.j.enqueue("DENY", "native_ssh_transfer_mixed", r.target.Host, 0)
		c.deny(q, "this session is recorded; a file transfer has to be a command of its own")
		return
	}
	if !c.awaitStart("Command") {
		return
	}
	mode := r.target.FileTransfer
	if kind == copyTransferCmd {
		allowed := mode == "allow" || (upload && mode == "no_download") || (!upload && mode == "no_upload")
		what := "Download"
		if upload {
			what = "Upload"
		}
		if !allowed {
			r.term.marker(what + " refused (" + firstWord(command) + "): off for this resource")
			r.j.enqueue("DENY", "native_ssh_transfer_off", r.target.Host, 0)
			c.deny(q, strings.ToLower(what)+"s are off for this resource")
			return
		}
		c.mu.Lock()
		c.command, c.upload = command, upload
		c.mu.Unlock()
		c.start(q, chanTransfer, what+" started: "+command)
		return
	}
	c.mu.Lock()
	c.command = command
	c.num = r.term.opened()
	num, cols, rows := c.num, c.cols, c.rows
	c.mu.Unlock()
	label := "$ " + command
	if len(label) > 60 {
		label = label[:57] + "..."
	}
	r.live.open(num, label, cols, rows)
	r.term.marker("$ " + command)
	if r.keys != nil {
		r.keys.post([]keyEvent{{AtMs: r.j.d.now().Sub(r.start).Milliseconds(), Kind: "command", Text: command}})
	}
	if r.ls != nil {
		r.ls.keyEvents([]keyEvent{{Kind: "command", Text: command}})
	}
	c.start(q, chanExec, "")
}

func firstWord(s string) string {
	if f := strings.Fields(s); len(f) > 0 {
		return f[0]
	}
	return s
}

// pumpUp carries what the user's client sends to the server.
func (c *sshRecChannel) pumpUp() {
	defer func() { _ = c.server.CloseWrite() }()
	c.mu.Lock()
	kind, gate := c.kind, c.gate
	typed := c.pty && (kind == chanTerminal || kind == chanExec)
	c.mu.Unlock()
	if kind == chanSftp && gate != nil {
		for {
			pkt, err := readSftpPacket(c.user)
			if err != nil {
				if errors.Is(err, errSftpPacket) {
					c.server.Close()
				}
				return
			}
			if !c.awaitInput() {
				return
			}
			fwd, err := gate.fromClient(pkt)
			if err != nil {
				return
			}
			if fwd {
				if _, err := c.server.Write(pkt); err != nil {
					return
				}
			}
		}
	}
	buf := make([]byte, 32*1024)
	for {
		n, err := c.user.Read(buf)
		if n > 0 && c.inputHeld() {
			if typed {
				n = 0 // the user's typing is dropped, not kept for later
			} else if !c.awaitInput() {
				return
			}
		}
		if n > 0 {
			c.typed(buf[:n])
			if kind == chanTransfer && c.upload {
				c.mu.Lock()
				c.moved += int64(n)
				c.mu.Unlock()
			}
			if kind == chanTerminal {
				if c.pass(buf[:n], false, "") != nil {
					return
				}
			} else if _, werr := c.server.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

// pass sends typed input on to the server, through the resource's command list. admin: it
// comes from whoever took control.
func (c *sshRecChannel) pass(b []byte, admin bool, by string) error {
	for len(b) > 0 {
		part := b
		c.mu.Lock()
		listed := c.cmds != nil
		c.mu.Unlock()
		if listed {
			if i := bytes.IndexAny(b[1:], "\r\n\x0f"); i >= 0 {
				part = b[:i+1] // each Enter by itself: what is before it must show first
			}
			if strings.IndexByte("\r\n\x0f", part[0]) >= 0 {
				c.look()
			}
		}
		b = b[len(part):]
		out := c.holdBackRefused(part)
		typed := ""
		c.mu.Lock()
		lines := c.lines
		if admin {
			lines = c.admin
		}
		if lines != nil {
			typed = lines.last
		}
		c.ran.keys(out, typed, by)
		c.keyAt = time.Now()
		c.mu.Unlock()
		if len(out) > 0 {
			if _, err := c.server.Write(out); err != nil {
				return err
			}
		}
	}
	return nil
}

// How long Enter waits for the terminal to show what the keys before it did: until it has been
// quiet, or at most.
const (
	lookQuiet = 40 * time.Millisecond
	lookMost  = 300 * time.Millisecond
)

// look tells the command list the line the terminal shows, where that is not the one typed.
func (c *sshRecChannel) look() {
	for {
		c.mu.Lock()
		if c.cmds == nil || !c.cmds.needsLook() {
			c.mu.Unlock()
			return
		}
		since := time.Since(c.keyAt)
		if since >= lookMost || c.shownAt.After(c.keyAt) && time.Since(c.shownAt) >= lookQuiet {
			c.cmds.onScreen = c.ran.command()
			c.mu.Unlock()
			return
		}
		c.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
}

// holdBackRefused passes typed input through the resource's command list: a line the list
// refuses is replaced, on its way to the server, by Ctrl-C, and the user is told why.
func (c *sshRecChannel) holdBackRefused(b []byte) []byte {
	c.mu.Lock()
	g := c.cmds
	var out []byte
	var refused []string
	if g != nil {
		out, refused = g.filter(b)
	}
	c.mu.Unlock()
	if g == nil {
		return b
	}
	for _, why := range refused {
		r := c.r
		r.term.marker("Command refused: " + why)
		r.j.enqueue("DENY", "native_ssh_command_denied", r.target.Host, 0)
		c.notice("Command refused (" + why + ")")
	}
	return out
}

func (c *sshRecChannel) typed(b []byte) {
	r := c.r
	if r.ls != nil {
		r.ls.mu.Lock()
		now := time.Now()
		r.ls.act.shift(now)
		r.ls.act.buckets[activityBuckets-1]++
		r.ls.mu.Unlock()
	}
	c.mu.Lock()
	lines := c.lines
	var evs []keyEvent
	if lines != nil {
		evs = lines.typed(b, r.j.d.now())
	}
	c.mu.Unlock()
	if len(evs) == 0 {
		return
	}
	if r.keys != nil {
		r.keys.post(evs)
	}
	if r.ls != nil {
		r.ls.keyEvents(evs)
	}
}

// pumpDown carries what the server sends to the user's client (stdout, or
// stderr), recording it as the channel's kind says.
func (c *sshRecChannel) pumpDown(stderr bool) {
	c.mu.Lock()
	kind, gate := c.kind, c.gate
	c.mu.Unlock()
	var src io.Reader = c.server
	var dst io.Writer = c.user
	if stderr {
		src, dst = c.server.Stderr(), c.user.Stderr()
	}
	if kind == chanSftp && gate != nil && !stderr {
		for {
			pkt, err := readSftpPacket(src)
			if err != nil {
				return
			}
			gate.fromServer(pkt)
			if c.writeUserPacket(pkt) != nil {
				return
			}
		}
	}
	buf := make([]byte, 32*1024)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			c.shown(buf[:n], kind, stderr)
			c.r.mu.Lock()
			c.r.down += int64(n)
			c.r.mu.Unlock()
			if !stderr {
				// A notice goes in between two writes, never inside one.
				c.writeMu.Lock()
			}
			_, werr := dst.Write(buf[:n])
			if !stderr {
				c.writeMu.Unlock()
				c.flushNotices()
			}
			if werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (c *sshRecChannel) writeUserPacket(pkt []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err := c.user.Write(pkt)
	return err
}

func (c *sshRecChannel) shown(b []byte, kind int, stderr bool) {
	r := c.r
	if stderr && (kind == chanSftp || kind == chanTransfer) {
		// What a transfer says beside its files is text like any other.
		c.mu.Lock()
		if c.num == 0 {
			c.num = r.term.opened()
		}
		num := c.num
		text, ok := c.errOut.text(b)
		c.mu.Unlock()
		if !ok {
			r.term.marker("Binary output not recorded")
		}
		r.term.output(num, text)
		return
	}
	switch kind {
	case chanTerminal, chanExec:
		c.mu.Lock()
		stream := &c.out
		if stderr {
			stream = &c.errOut
		}
		text, ok := stream.text(b)
		if c.lines != nil {
			c.lines.shown(b)
		}
		if c.cmds != nil && kind == chanTerminal {
			c.cmds.shown(b)
		}
		if c.admin != nil {
			c.admin.shown(b)
		}
		ran := c.ran.shown(b)
		c.shownAt = time.Now()
		num := c.num
		c.mu.Unlock()
		if !ok {
			r.term.marker("Binary output not recorded")
		}
		r.term.output(num, text)
		r.live.output(num, text)
		if len(ran) > 0 {
			if r.keys != nil {
				r.keys.later(ran)
			}
			if r.ls != nil {
				r.ls.keyEvents(ran)
			}
		}
	case chanTransfer:
		if !c.upload {
			c.mu.Lock()
			c.moved += int64(len(b))
			c.mu.Unlock()
		}
	}
}

func (c *sshRecChannel) transferDone(t sftpTransfer, partial bool) {
	c.r.transferAudit(t.upload, t.path, t.bytes, partial, "sftp")
}

func (c *sshRecChannel) sftpChange(op, path string, refused bool) {
	r := c.r
	if refused {
		r.term.marker("SFTP " + op + " refused: " + path)
		r.j.enqueue("DENY", "native_ssh_sftp_"+op+"_off", r.target.Host, 0)
		return
	}
	r.term.marker("SFTP " + op + ": " + path)
	r.liveEvent("file", "SFTP "+op+" "+path)
	r.j.d.audit.Enqueue(AuditEvent{
		Timestamp: time.Now(), UserID: r.j.tk.UserID, SiteID: r.j.tk.SiteID, Host: r.target.Host,
		Method: "SFTP", Path: "/" + strings.TrimLeft(path, "/"), Status: 200, Decision: "ALLOW", Reason: "sftp:" + op,
		ClientIP: r.j.clientIP, UserAgent: r.j.client,
	})
}

func (r *sshRecSession) transferAudit(upload bool, path string, bytes int64, partial bool, via string) {
	method := verbDownload
	verb := "Downloaded"
	if upload {
		method, verb = verbUpload, "Uploaded"
	}
	status := 200
	if partial {
		method += "-PARTIAL"
		verb += " (partly)"
		status = 499
	}
	name := strings.TrimLeft(path, "/")
	if len(name) > maxFilenameLen {
		name = name[:maxFilenameLen]
	}
	r.term.marker(fmt.Sprintf("%s %s (%s, %d bytes)", verb, path, via, bytes))
	r.liveEvent("file", verb+" "+path)
	if r.j.d.audit != nil {
		r.j.d.audit.Enqueue(AuditEvent{
			Timestamp: time.Now(), UserID: r.j.tk.UserID, SiteID: r.j.tk.SiteID, Host: r.target.Host,
			Method: method, Path: "/" + name, Status: status, BytesOut: bytes, Decision: "ALLOW", Reason: via,
			ClientIP: r.j.clientIP, UserAgent: r.j.client,
		})
	}
}

func (c *sshRecChannel) finish() {
	c.mu.Lock()
	kind, gate, command, upload, moved := c.kind, c.gate, c.command, c.upload, c.moved
	skipped := c.out.skipped + c.errOut.skipped
	c.mu.Unlock()
	switch kind {
	case chanSftp:
		if gate != nil {
			gate.finish()
		}
		c.r.term.marker("File transfer (SFTP) ended")
	case chanTransfer:
		c.r.transferAudit(upload, command, moved, false, firstWord(command))
	case chanExec:
		if skipped > 0 {
			c.r.term.marker(fmt.Sprintf("%d bytes of binary output were not recorded", skipped))
		}
	}
	if kind == chanTerminal || kind == chanExec {
		c.mu.Lock()
		num := c.num
		c.mu.Unlock()
		c.r.live.closeTerm(num)
	}
}

// isTerminal: an interactive shell the user sees, where a notice can go.
func (c *sshRecChannel) isTerminal() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.kind == chanTerminal && c.pty
}

// notice queues a line for the user's terminal and writes it at once if it
// can (true); otherwise it goes after the server's next output that leaves
// the terminal settled.
func (c *sshRecChannel) notice(text string) bool {
	c.mu.Lock()
	c.notices = append(c.notices, text)
	c.mu.Unlock()
	return c.flushNotices()
}

func (c *sshRecChannel) flushNotices() bool {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	c.mu.Lock()
	num, pending, split := c.num, len(c.notices), len(c.out.pending) > 0
	c.mu.Unlock()
	if pending == 0 {
		return true
	}
	settled, prompt := c.r.live.settled(num)
	if split || !settled {
		return false
	}
	c.mu.Lock()
	texts := c.notices
	c.notices = nil
	c.mu.Unlock()
	var b strings.Builder
	for _, text := range texts {
		b.WriteString(noticeLine(text))
		c.r.term.marker("Shown to the user: " + text)
	}
	// The prompt and anything typed after it, drawn again below the notice.
	b.WriteString(prompt)
	if _, err := io.WriteString(c.user, b.String()); err != nil {
		return false
	}
	c.r.live.output(num, b.String())
	return true
}

// channelConn lets an SSH server run inside an SSH channel: the jump's
// direct-tcpip channel carries the user's inner SSH connection.
type channelConn struct {
	ssh.Channel
}

type channelAddr struct{}

func (channelAddr) Network() string { return "ssh-channel" }
func (channelAddr) String() string  { return "jump" }

func (c *channelConn) LocalAddr() net.Addr              { return channelAddr{} }
func (c *channelConn) RemoteAddr() net.Addr             { return channelAddr{} }
func (c *channelConn) SetDeadline(time.Time) error      { return nil }
func (c *channelConn) SetReadDeadline(time.Time) error  { return nil }
func (c *channelConn) SetWriteDeadline(time.Time) error { return nil }
