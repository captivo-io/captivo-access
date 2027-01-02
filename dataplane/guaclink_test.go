package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
	"github.com/kurtserdar/captivo-access/tunnel"
)

// fakeGuacd is one session: whoever joins gets the picture, then what everyone gets.
type fakeGuacd struct {
	mu     sync.Mutex
	users  map[net.Conn]bool
	n      int
	got    []string // from the session's own user
	viewed []string // from whoever joined
	owner  net.Conn
	closed bool
}

func (g *fakeGuacd) serve(c net.Conn) {
	defer c.Close()
	br := bufio.NewReader(c)
	_, args, err := parseInstruction(br)
	if err != nil {
		return
	}
	_, _ = c.Write(encodeInstruction("args", "VERSION_1_5_0", "hostname"))
	for op := ""; op != "connect"; {
		if op, _, err = parseInstruction(br); err != nil {
			return
		}
	}
	joins := strings.HasPrefix(args[0], "$")
	g.mu.Lock()
	_, _ = c.Write(encodeInstruction("ready", "$one"))
	if joins {
		_, _ = c.Write(encodeInstruction("picture", fmt.Sprint(g.n)))
	} else {
		g.owner = c
		_, _ = c.Write(encodeInstruction("filesystem", "0", "Files"))
	}
	g.users[c] = true
	g.mu.Unlock()
	for {
		op, a, err := parseInstruction(br)
		g.mu.Lock()
		if err != nil {
			delete(g.users, c)
			g.closed = g.closed || !joins
			g.mu.Unlock()
			return
		}
		if !joins {
			g.got = append(g.got, op+" "+strings.Join(a, " "))
		} else {
			g.viewed = append(g.viewed, op+" "+strings.Join(a, " "))
		}
		g.mu.Unlock()
	}
}

// draw sends everyone step n and the sync after it.
func (g *fakeGuacd) draw() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.n++
	for c := range g.users {
		_, _ = c.Write(append(encodeInstruction("step", fmt.Sprint(g.n)), encodeInstruction("sync", fmt.Sprint(1000+g.n))...))
	}
}

func (g *fakeGuacd) heard(what string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, s := range g.got {
		if s == what {
			return true
		}
	}
	return false
}

func (g *fakeGuacd) over() bool { g.mu.Lock(); defer g.mu.Unlock(); return g.closed }

type linkLab struct {
	t     *testing.T
	guacd *fakeGuacd
	hub   *SessionHub
	url   string
	deny  bool
	cmds  *CommandPolicy
}

func newLinkLab(t *testing.T) *linkLab {
	lab := &linkLab{t: t, guacd: &fakeGuacd{users: map[net.Conn]bool{}}, hub: NewSessionHub()}
	manager := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		switch r.URL.Path {
		case "/api/internal/session/resolve":
			_ = json.NewEncoder(w).Encode(map[string]string{"userId": strings.TrimPrefix(in["token"].(string), "token-")})
		case "/api/internal/gateway/view-authz":
			_ = json.NewEncoder(w).Encode(map[string]bool{"allow": true})
		case "/api/internal/access/check":
			_ = json.NewEncoder(w).Encode(map[string]any{"allow": !lab.deny, "reason": "revoked"})
		case "/api/internal/gateway/descriptor":
			_ = json.NewEncoder(w).Encode(map[string]any{"protocol": "ssh", "targetHost": "h", "targetPort": 22, "guacdAddress": "g:4822", "connectorId": "c1", "commands": lab.cmds})
		default:
			_, _ = w.Write([]byte("{}"))
		}
	}))
	a, b := net.Pipe()
	srv, _ := yamux.Server(a, tunnel.SessionConfig())
	cli, _ := yamux.Client(b, tunnel.SessionConfig())
	go func() {
		for {
			st, err := cli.Accept()
			if err != nil {
				return
			}
			go func() {
				if _, err := tunnel.ReadFrame(st); err != nil {
					return
				}
				resp, _ := json.Marshal(tunnel.GuacdDialResponse{})
				_ = tunnel.WriteFrame(st, resp)
				lab.guacd.serve(st)
			}()
		}
	}()
	reg := NewRegistry()
	reg.Set("c1", &Session{mux: srv})
	ctrl, audit := NewControlClient(manager.URL, "s"), NewAuditQueue(100)
	var open sync.WaitGroup // tunnels read the times a test sets (setTimes) until they end
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		open.Add(1)
		defer open.Done()
		if r.URL.Path == "/guac-view" {
			serveGuacView(lab.hub, ctrl, reg, w, r)
			return
		}
		serveGuacTunnel(ctrl, reg, lab.hub, audit, w, r)
	}))
	lab.url = web.URL
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				lab.guacd.draw()
			}
		}
	}()
	t.Cleanup(func() {
		close(stop)
		web.Close()
		manager.Close()
		srv.Close()
		cli.Close()
		open.Wait()
	})
	return lab
}

func (l *linkLab) open(user, query string) *websocket.Conn {
	l.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, l.url+"/?site=s1&"+query, &websocket.DialOptions{Subprotocols: []string{"guacamole"}, HTTPHeader: http.Header{"Cookie": {"ca_session=token-" + user}}})
	if err != nil {
		if resp != nil {
			l.t.Logf("status %d", resp.StatusCode)
		}
		return nil
	}
	return c
}

// until reads until an instruction with this opcode comes, and returns all read.
func (l *linkLab) until(c *websocket.Conn, op string) (seen []guacInst) {
	l.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, data, err := c.Read(ctx)
		if err != nil {
			l.t.Fatalf("waiting for %q after %d instructions: %v", op, len(seen), err)
		}
		in, err := splitInstructions(data)
		if err != nil {
			l.t.Fatal(err)
		}
		seen = append(seen, in...)
		if in[0].op == op {
			return seen
		}
	}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("did not happen: %s", what)
}

func send(t *testing.T, c *websocket.Conn, s string) {
	t.Helper()
	if err := c.Write(context.Background(), websocket.MessageText, []byte(s)); err != nil {
		t.Fatal(err)
	}
}

func setTimes(t *testing.T, away, silent time.Duration) {
	a, s := awayGrace, silentAfter
	awayGrace, silentAfter = away, silent
	t.Cleanup(func() { time.Sleep(50 * time.Millisecond); awayGrace, silentAfter = a, s })
}

func TestAPhoneComesBackToItsSession(t *testing.T) {
	setTimes(t, 10*time.Second, 5*time.Second)
	lab := newLinkLab(t)
	c := lab.open("ann", "keep=1")
	seen := lab.until(c, "step")
	id := ""
	for _, in := range seen {
		if in.op == "captivo-session" {
			id = in.args[0]
		}
	}
	if id == "" {
		t.Fatal("the session was not named")
	}
	send(t, c, "3.key,5.65507,1.1;")
	eventually(t, "the key reaches guacd", func() bool { return lab.guacd.heard("key 65507 1") })
	_ = c.CloseNow()
	eventually(t, "a held key is let go", func() bool { return lab.guacd.heard("key 65507 0") })
	lab.guacd.mu.Lock()
	from := len(lab.guacd.got)
	lab.guacd.mu.Unlock()
	eventually(t, "guacd is answered while the user is away", func() bool {
		lab.guacd.mu.Lock()
		defer lab.guacd.mu.Unlock()
		return len(lab.guacd.got) > from+5 && strings.HasPrefix(lab.guacd.got[len(lab.guacd.got)-1], "sync ")
	})

	if o := lab.open("bob", "resume="+id); o != nil {
		if got := lab.until(o, "captivo-gone"); len(got) != 1 {
			t.Errorf("another user was sent %v", got)
		}
	}
	for round := 0; round < 3; round++ {
		c = lab.open("ann", "resume="+id)
		var steps []string
		files, picture := false, ""
		for len(steps) < 80 {
			for _, in := range lab.until(c, "step") {
				switch in.op {
				case "filesystem":
					files = true
				case "picture":
					picture = in.args[0]
				case "step":
					steps = append(steps, in.args[0])
				}
			}
		}
		if !files || picture == "" {
			t.Fatalf("files offered %v, picture %q", files, picture)
		}
		want := 0
		_, _ = fmt.Sscan(picture, &want)
		for _, s := range steps {
			if want++; s != fmt.Sprint(want) {
				t.Fatalf("round %d: step %s where %d belongs: something was lost or drawn twice", round, s, want)
			}
		}
		lab.guacd.mu.Lock()
		users := len(lab.guacd.users)
		lab.guacd.mu.Unlock()
		if users != 1 {
			t.Errorf("%d connections to guacd are left, want the session's own", users)
		}
		// The next round takes over from this connection, which is still open.
	}
	send(t, c, "3.key,2.97,1.1;")
	eventually(t, "typing goes on", func() bool { return lab.guacd.heard("key 97 1") })
	send(t, c, "10.disconnect;")
	eventually(t, "leaving ends the session at once", func() bool { return lab.guacd.over() && lab.hub.Get(id) == nil })
	lab.until(lab.open("ann", "resume="+id), "captivo-gone")
}

func TestAnAwaySessionEnds(t *testing.T) {
	setTimes(t, 200*time.Millisecond, 5*time.Second)
	t.Run("when its user does not come back", func(t *testing.T) {
		lab := newLinkLab(t)
		c := lab.open("ann", "keep=1")
		lab.until(c, "step")
		_ = c.CloseNow()
		eventually(t, "the session ends", lab.guacd.over)
	})
	t.Run("at once when it is not a phone's", func(t *testing.T) {
		awayGrace = time.Minute
		lab := newLinkLab(t)
		c := lab.open("ann", "")
		for _, in := range lab.until(c, "step") {
			if in.op == "captivo-session" {
				t.Error("a session that is not kept was named")
			}
		}
		_ = c.CloseNow()
		eventually(t, "the session ends", lab.guacd.over)
	})
	t.Run("and is not given back once access is gone", func(t *testing.T) {
		awayGrace = time.Minute
		lab := newLinkLab(t)
		c := lab.open("ann", "keep=1")
		id := ""
		for _, in := range lab.until(c, "step") {
			if in.op == "captivo-session" {
				id = in.args[0]
			}
		}
		lab.deny = true
		if lab.open("ann", "resume="+id) != nil {
			t.Error("let back in without access")
		}
		lab.hub.Terminate(id)
		eventually(t, "an admin still ends it", lab.guacd.over)
	})
}

func TestASilentPhoneIsAway(t *testing.T) {
	setTimes(t, 300*time.Millisecond, 200*time.Millisecond)
	lab := newLinkLab(t)
	lab.until(lab.open("ann", "keep=1"), "step") // and then says nothing, its socket still open
	eventually(t, "the session ends", lab.guacd.over)
}

func TestACommandListHoldsAfterACutOff(t *testing.T) {
	setTimes(t, 10*time.Second, 5*time.Second)
	lab := newLinkLab(t)
	lab.cmds = &CommandPolicy{Mode: "deny", Entries: []string{"rm"}, Name: "l"}
	c := lab.open("ann", "keep=1")
	id := ""
	for _, in := range lab.until(c, "step") {
		if in.op == "captivo-session" {
			id = in.args[0]
		}
	}
	// Cut off with Ctrl and a finger down.
	send(t, c, "3.key,5.65507,1.1;5.touch,1.4,2.10,2.20,1.5,1.5,1.0,1.1;")
	eventually(t, "both reach guacd", func() bool { return lab.guacd.heard("key 65507 1") && lab.guacd.heard("touch 4 10 20 5 5 0 1") })
	_ = c.CloseNow()
	eventually(t, "both are let go", func() bool { return lab.guacd.heard("key 65507 0") && lab.guacd.heard("touch 4 10 20 0 0 0 0") })
	c = lab.open("ann", "resume="+id)
	lab.until(c, "step")
	send(t, c, "3.key,3.114,1.1;3.key,3.109,1.1;3.key,2.32,1.1;3.key,3.120,1.1;3.key,5.65293,1.1;")
	eventually(t, "the refused line is dropped", func() bool { return lab.guacd.heard("key 99 1") })
	if lab.guacd.heard("key 65293 1") {
		t.Error("the refused line ran")
	}
	send(t, c, "10.disconnect;")
	eventually(t, "the session ends", lab.guacd.over)
}

// A message read just before the connection was cut off goes nowhere, and a key
// whose press was on its way is let go: neither stays for who comes next.
func TestNothingIsTypedByAConnectionCutOff(t *testing.T) {
	here, guacd := net.Pipe()
	defer here.Close()
	got := make(chan string, 8)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := guacd.Read(buf)
			if err != nil {
				return
			}
			got <- string(buf[:n])
		}
	}()
	l := newGuacLink(here, "x", true)
	out := &guacBrowser{}
	l.out = out
	press, up := "3.key,5.65507,1.1;", "3.key,5.65507,1.0;"
	if _, err := l.input(out, []byte(press)); err != nil || <-got != press {
		t.Fatal("typing did not go through", err)
	}
	l.out = nil
	if _, err := l.input(out, []byte(press)); err != nil {
		t.Fatal(err)
	}
	select {
	case s := <-got:
		t.Fatalf("typed after the cut: %q", s)
	case <-time.After(50 * time.Millisecond):
	}
	// Cut off between the look and the press: the list is busy for that long.
	l.out, l.down = out, heldInput{}
	l.gate = newGuacCmdGate(&CommandPolicy{Mode: "deny", Entries: []string{"rm"}, Name: "l"})
	l.gate.mu.Lock()
	sent := make(chan error, 1)
	go func() { _, err := l.input(out, []byte(press)); sent <- err }()
	time.Sleep(50 * time.Millisecond)
	l.mu.Lock()
	l.out = nil
	l.mu.Unlock()
	l.gate.mu.Unlock()
	if s := <-got; s != press+up {
		t.Fatalf("the key stayed down: %q", s)
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
}
