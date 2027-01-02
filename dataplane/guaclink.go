package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

// A phone cuts the browser's connection when its user looks at another app for
// a moment. A session opened with keep=1 (phones and tablets, see
// mobile sessions in session-client.tsx) survives that: guacd stays connected
// and is answered from here, and the same user may come back to it.
//
// guacd sends a whole picture only to a user who joins, and joined users have
// no file transfer. So whoever comes back is shown the picture of a second,
// joining connection up to a sync that the session's own connection has sent
// too; from there both are in the same state and the session's own goes on.

var (
	awayGrace   = 3 * time.Minute  // how long a session waits for its user
	silentAfter = 12 * time.Second // a browser not heard from for this long is gone
	catchUpTime = 12 * time.Second // to show a returning user the picture
)

const heldMax = 32 << 20 // what may be held back for a returning user

var (
	errLinkLeft = errors.New("the user left")
	errLinkAway = errors.New("the user did not come back")
	errLinkGone = errors.New("the session has ended")
)

// guacBrowser is one connection of the session's user.
type guacBrowser struct {
	c    *websocket.Conn
	read chan struct{} // closed when nothing more is read from it
}

// guacLink is guacd's session on one side and its user's browser, while there
// is one, on the other.
type guacLink struct {
	guac net.Conn
	keep bool
	id   string
	end  chan error // why the session is over; read once

	gmu sync.Mutex // whole messages to guacd: from the browser, and from here

	mu      sync.Mutex
	out     *guacBrowser // nil while the user is away
	over    bool
	joining bool // the user is being shown the picture; live instructions wait in held
	held    [][]byte
	heldLen int
	files   []byte // guacd's offer of the session's files, for a browser that comes back
	timer   *time.Timer
	down    heldInput    // by the user
	gate    *guacCmdGate // the command list, which must hear of what is let go here
	away    *atomic.Bool // the hub's: the user is not there
	serve   func(*guacBrowser)
}

func newGuacLink(guac net.Conn, id string, keep bool) *guacLink {
	return &guacLink{guac: guac, id: id, keep: keep, end: make(chan error, 1)}
}

func (l *guacLink) finish(err error) {
	select {
	case l.end <- err:
	default:
	}
}

// close ends the user's connection with the session.
func (l *guacLink) close() {
	l.mu.Lock()
	l.over = true
	out := l.out
	l.out = nil
	l.held = nil
	if l.timer != nil {
		l.timer.Stop()
	}
	l.mu.Unlock()
	if out != nil {
		_ = out.c.CloseNow()
	}
}

func (l *guacLink) toGuacd(data []byte) error {
	l.gmu.Lock()
	defer l.gmu.Unlock()
	_, err := l.guac.Write(data)
	return err
}

// syncTime is a sync instruction's timestamp.
func syncTime(inst []byte) (string, bool) {
	if !bytes.HasPrefix(inst, []byte("4.sync,")) {
		return "", false
	}
	in, err := splitInstructions(inst)
	if err != nil || len(in) != 1 || len(in[0].args) == 0 {
		return "", false
	}
	return in[0].args[0], true
}

// deliver passes one instruction from guacd to the user. While they are away
// guacd is answered here: it drops a user it hears nothing from.
func (l *guacLink) deliver(inst []byte) error {
	if !l.keep {
		l.mu.Lock()
		out := l.out
		l.mu.Unlock()
		if out == nil {
			return errLinkGone
		}
		return out.c.Write(context.Background(), websocket.MessageText, inst)
	}
	l.mu.Lock()
	if bytes.HasPrefix(inst, []byte("10.filesystem,")) {
		l.files = append([]byte(nil), inst...)
	}
	out, joining := l.out, l.joining
	if joining {
		if l.heldLen += len(inst); l.heldLen <= heldMax {
			l.held = append(l.held, append([]byte(nil), inst...))
		}
	}
	l.mu.Unlock()
	if out == nil || joining {
		if ts, ok := syncTime(inst); ok {
			return l.toGuacd(encodeInstruction("sync", ts))
		}
		return nil
	}
	if err := l.write(out, inst); err != nil {
		l.leave(out)
	}
	return nil
}

func (l *guacLink) write(out *guacBrowser, inst []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), silentAfter)
	defer cancel()
	return out.c.Write(ctx, websocket.MessageText, inst)
}

// next reads the user's next message; one who says nothing is gone.
func (l *guacLink) next(out *guacBrowser) ([]byte, error) {
	ctx, cancel := context.Background(), func() {}
	if l.keep {
		ctx, cancel = context.WithTimeout(ctx, silentAfter)
	}
	defer cancel()
	_, data, err := out.c.Read(ctx)
	return data, err
}

// left: the user's connection ended, or they left the session themselves.
func (l *guacLink) left(out *guacBrowser, err error) {
	if !l.keep || errors.Is(err, errLinkLeft) {
		l.finish(err)
		return
	}
	l.leave(out)
}

// asksToLeave: the browser's Leave session sends guacd's disconnect.
func asksToLeave(data []byte) bool {
	return bytes.Contains(data, []byte("10.disconnect;"))
}

// input passes on what the user typed, through the command list, and remembers
// what they hold down, to let go of it when they are cut off. What was read from
// a connection that has been cut off since goes nowhere: the keys were let go
// already, and the next connection may be typing.
func (l *guacLink) input(out *guacBrowser, data []byte) (notes []string, err error) {
	if l.gate == nil {
		return l.inputPart(out, data)
	}
	for _, part := range l.gate.parts(data) {
		n, err := l.inputPart(out, part)
		notes = append(notes, n...)
		if err != nil {
			return notes, err
		}
	}
	return notes, nil
}

func (l *guacLink) inputPart(out *guacBrowser, data []byte) (notes []string, err error) {
	l.gmu.Lock()
	defer l.gmu.Unlock()
	l.mu.Lock()
	there := l.out == out
	l.mu.Unlock()
	if !there {
		return nil, nil
	}
	// From here on it is all sent: the list and the terminal hold the same line.
	if l.gate != nil {
		l.gate.look(data, func(b []byte) error { _, err := l.guac.Write(b); return err })
		data, notes = l.gate.process(data)
	}
	if len(data) == 0 {
		return notes, nil
	}
	l.mu.Lock()
	l.down.note(data)
	var up []byte
	if l.out != out { // cut off just now: leave did not know of these keys
		up = l.down.release()
	}
	l.mu.Unlock()
	if len(up) > 0 {
		if l.gate != nil {
			up, _ = l.gate.process(up)
		}
		data = append(data[:len(data):len(data)], up...)
	}
	_, err = l.guac.Write(data)
	return notes, err
}

// letGo lets go of what the user holds down: someone else types now.
func (l *guacLink) letGo() error {
	l.mu.Lock()
	up := l.down.release()
	l.mu.Unlock()
	return l.up(up)
}

// up passes on what lets go of keys, through the command list.
func (l *guacLink) up(up []byte) error {
	if l.gate != nil && len(up) > 0 {
		up, _ = l.gate.process(up)
	}
	if len(up) == 0 {
		return nil
	}
	return l.toGuacd(up)
}

// leave marks the user away and starts the wait for them.
func (l *guacLink) leave(out *guacBrowser) {
	l.mu.Lock()
	if l.out != out || l.over {
		l.mu.Unlock()
		return
	}
	l.out, l.joining, l.held, l.heldLen = nil, false, nil, 0
	if l.away != nil {
		l.away.Store(true)
	}
	up := l.down.release()
	if l.timer != nil {
		l.timer.Stop()
	}
	l.timer = time.AfterFunc(awayGrace, func() {
		l.mu.Lock()
		away := l.out == nil
		l.mu.Unlock()
		if away {
			l.finish(errLinkAway)
		}
	})
	l.mu.Unlock()
	_ = out.c.CloseNow()
	_ = l.up(up)
	log.Printf("guac-tunnel session=%s: user away, waiting for them", l.id)
}

// take gives the session to a new connection of its user, in place of one that
// may not be known to be dead yet.
func (l *guacLink) take(c *websocket.Conn) (*guacBrowser, error) {
	out := &guacBrowser{c: c, read: make(chan struct{})}
	l.mu.Lock()
	old := l.out
	l.mu.Unlock()
	if old != nil {
		l.leave(old)
		<-old.read
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.over || l.out != nil {
		return nil, errLinkGone
	}
	if l.timer != nil {
		l.timer.Stop()
	}
	l.out, l.joining, l.held, l.heldLen = out, true, nil, 0
	if l.away != nil {
		l.away.Store(false)
	}
	return out, nil
}

// catchUp hands over from the joining connection, which has just shown the
// user the picture as of sync ts, to the session's own: what that one sent
// after the same sync follows. False if it has not sent that sync.
func (l *guacLink) catchUp(out *guacBrowser, ts string) (bool, error) {
	for wait := time.Duration(0); wait < time.Second; wait += 20 * time.Millisecond {
		l.mu.Lock()
		if l.out != out || l.heldLen > heldMax {
			l.mu.Unlock()
			return false, errLinkGone
		}
		for i, inst := range l.held {
			if t, ok := syncTime(inst); !ok || t != ts {
				continue
			}
			// Held under mu: what guacd sends meanwhile comes after these.
			var err error
			for _, later := range l.held[i+1:] {
				if err = l.write(out, later); err != nil {
					break
				}
			}
			l.joining, l.held, l.heldLen = false, nil, 0
			l.mu.Unlock()
			return err == nil, err
		}
		l.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	return false, nil
}

// joinGuacd opens a second connection to a running guacd session, as one more
// user of it: guacd sends it the current picture, then what changes.
func joinGuacd(sess *Session, guacdAddr, connID string, r *http.Request, audio ...string) (guac net.Conn, br *bufio.Reader, ready []string, err error) {
	guac, err = dialGuacd(sess, guacdAddr)
	if err != nil {
		return nil, nil, nil, err
	}
	defer func() {
		if err != nil {
			_ = guac.Close()
		}
	}()
	br = bufio.NewReader(guac)
	if _, err = guac.Write(encodeInstruction("select", connID)); err != nil {
		return
	}
	op, argNames, err := parseInstruction(br)
	if err != nil || op != "args" {
		return guac, br, nil, errors.Join(errors.New("expected args, got "+strconv.Quote(op)), err)
	}
	_, _ = guac.Write(encodeInstruction("size", qInt(r, "w", 1280, 640, 5120), qInt(r, "h", 800, 480, 2880), qInt(r, "dpi", 96, 72, 240)))
	_, _ = guac.Write(encodeInstruction(append([]string{"audio"}, audio...)...))
	_, _ = guac.Write(encodeInstruction("video"))
	_, _ = guac.Write(encodeInstruction("image"))
	if _, err = guac.Write(buildConnect(argNames, GuacConn{})); err != nil {
		return
	}
	op, ready, err = parseInstruction(br)
	if err != nil || op != "ready" {
		return guac, br, nil, errors.Join(errors.New("expected ready, got "+strconv.Quote(op)), err)
	}
	return guac, br, ready, nil
}

// serveGuacResume takes the user of a kept session back to it. Being let in is
// checked as when it was opened: their sign-in, their access, their address.
func serveGuacResume(ctrl *ControlClient, reg *Registry, hub *SessionHub, sessionToken, userID, siteID, clientIP string, w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("resume")
	var link *guacLink
	ls := hub.Get(id)
	if ls != nil && ls.userID == userID && ls.siteID == siteID {
		link = ls.guacLink()
	}
	if link != nil {
		if reason, ok := accessReason(ctrl, userID, siteID, signIn{Kind: signInSession, Token: sessionToken}, clientIP); !ok || reason != "" {
			log.Printf("guac-tunnel session=%s user=%s: may not come back (%s)", id, userID, reason)
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, Subprotocols: []string{"guacamole"}})
	if err != nil {
		return
	}
	c.SetReadLimit(32 << 20)
	gone := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = c.Write(ctx, websocket.MessageText, encodeInstruction("captivo-gone"))
		_ = c.Close(websocket.StatusNormalClosure, "")
	}
	if link == nil {
		gone()
		return
	}
	out, err := link.take(c)
	if err != nil {
		gone()
		return
	}
	ls.SetAuth(sessionToken, clientIP)
	if err := link.show(out, ls, reg, r); err != nil {
		log.Printf("guac-tunnel session=%s user=%s: could not come back: %v", id, userID, err)
		link.leave(out)
		return
	}
	log.Printf("guac-tunnel session=%s user=%s: back", id, userID)
}

// show brings a returning user up to date and then lets the session go on.
func (l *guacLink) show(out *guacBrowser, ls *liveSession, reg *Registry, r *http.Request) error {
	reading := false
	defer func() {
		if !reading {
			close(out.read)
		}
	}()
	connID, connectorID, guacdAddr := ls.shareInfo()
	sess := reg.Get(connectorID)
	if sess == nil {
		return errors.New("connector offline")
	}
	guac, br, ready, err := joinGuacd(sess, guacdAddr, connID, r, "audio/L8", "audio/L16")
	if err != nil {
		return err
	}
	defer guac.Close()
	_ = guac.SetReadDeadline(time.Now().Add(catchUpTime))
	l.mu.Lock()
	files := l.files
	l.mu.Unlock()
	for _, inst := range [][]byte{encodeInstruction(append([]string{"ready"}, ready...)...), encodeInstruction("captivo-session", l.id), files} {
		if len(inst) == 0 {
			continue
		}
		if err := l.write(out, inst); err != nil {
			return err
		}
	}
	reading = true
	go l.serve(out)
	for {
		inst, err := readRawInstruction(br)
		if err != nil {
			return err
		}
		if captivoNotice(inst) {
			continue
		}
		if err := l.write(out, inst); err != nil {
			return err
		}
		if ts, ok := syncTime(inst); ok {
			if done, err := l.catchUp(out, ts); done || err != nil {
				return err
			}
		}
	}
}

// SetLink makes a session one its user can come back to.
func (ls *liveSession) SetLink(l *guacLink) {
	l.mu.Lock()
	l.away = &ls.away
	l.mu.Unlock()
	ls.mu.Lock()
	ls.link = l
	ls.mu.Unlock()
}

func (ls *liveSession) guacLink() *guacLink {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.link
}
