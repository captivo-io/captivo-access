package main

import (
	"strconv"
	"sync"
	"time"
)

// heldInput is what one party of a browser session holds down: whoever loses
// the right to type, or the connection, has it let go for them. A Ctrl left
// down would turn what the next one types into something else.
type heldInput struct {
	keys    map[string]bool
	mouse   []string            // where the pointer is, if a button is down
	touches map[string][]string // fingers down (Windows touch), and where
}

// note follows a message that goes to guacd.
func (h *heldInput) note(data []byte) {
	insts, err := splitInstructions(data)
	if err != nil {
		return
	}
	if h.keys == nil {
		h.keys, h.touches = map[string]bool{}, map[string][]string{}
	}
	for _, in := range insts {
		switch {
		case in.op == "key" && in.args[1] == "1":
			h.keys[in.args[0]] = true
		case in.op == "key":
			delete(h.keys, in.args[0])
		case in.op == "mouse" && len(in.args) >= 3 && in.args[2] != "0":
			h.mouse = in.args[:2]
		case in.op == "mouse":
			h.mouse = nil
		case in.op == "touch" && len(in.args) >= 7: // id, x, y, radii, angle, force
			if f, err := strconv.ParseFloat(in.args[6], 64); err == nil && f > 0 {
				h.touches[in.args[0]] = in.args[1:3]
			} else {
				delete(h.touches, in.args[0])
			}
		}
	}
}

// release is what lets go of it all; nil when nothing is held.
func (h *heldInput) release() (up []byte) {
	for k := range h.keys {
		up = append(up, encodeInstruction("key", k, "0")...)
	}
	if h.mouse != nil {
		up = append(up, encodeInstruction("mouse", h.mouse[0], h.mouse[1], "0")...)
	}
	for id, at := range h.touches {
		up = append(up, encodeInstruction("touch", id, at[0], at[1], "0", "0", "0", "0")...)
	}
	*h = heldInput{}
	return up
}

// guacTyping is what a browser session does with typed input whoever types it:
// its user, or a viewer who took control (guacview.go). The command list is the
// resource's, so it holds for both, and both are in the keystroke log.
type guacTyping struct {
	gate    *guacCmdGate         // nil: no command list
	refused func(why string)     // a line of the viewer's was held back
	log     func(evs []keyEvent) // nil: no keystroke log
	mu      sync.Mutex           // keys
	keys    *keyObserver         // what viewers in control type
	who     string               // the one typing now
}

// typed logs what a viewer in control sent.
func (t *guacTyping) typed(data []byte, who string) {
	if t.log == nil {
		return
	}
	t.mu.Lock()
	t.who = who
	evs := t.keys.observe(data, time.Now())
	t.mu.Unlock()
	t.post(evs, who)
}

// done logs what a viewer typed without ending the line.
func (t *guacTyping) done(who string) {
	if t.log == nil {
		return
	}
	t.mu.Lock()
	evs := t.keys.flush(time.Now())
	t.mu.Unlock()
	t.post(evs, who)
}

func (t *guacTyping) post(evs []keyEvent, who string) {
	if len(evs) == 0 {
		return
	}
	for i := range evs {
		evs[i].By = byOf(who)
	}
	t.log(evs)
}

// controllerInput is a viewer's way to guacd.
type controllerInput struct {
	ls     *liveSession
	viewer watcher
	typing *guacTyping
	gate   *guacCmdGate
	write  func([]byte) error
	notify func(string)

	mu      sync.Mutex
	held    heldInput
	typedIn bool // since it last had control
}

func newControllerInput(ls *liveSession, v watcher, write func([]byte) error, notify func(string)) *controllerInput {
	c := &controllerInput{ls: ls, viewer: v, typing: ls.guacTyping(), write: write, notify: notify}
	if c.typing == nil {
		c.typing = &guacTyping{}
	}
	if c.typing.gate != nil {
		c.gate = c.typing.gate.another()
	}
	return c
}

// message passes on one message of the viewer's: input only while it holds control.
func (c *controllerInput) message(data []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	allowed := c.ls.viewerInputAllowed(c.viewer.id)
	if !allowed {
		if err := c.letGo(); err != nil {
			return err
		}
	}
	data = viewerMessage(data, allowed)
	if len(data) == 0 {
		return nil
	}
	if allowed {
		c.typedIn = true
		c.typing.typed(data, c.viewer.who())
		if c.gate != nil {
			for _, part := range c.gate.parts(data) {
				c.gate.look(part, c.write)
				part, notes := c.gate.process(part)
				for _, n := range notes {
					c.notify(n)
					c.typing.refused(n)
				}
				if len(part) == 0 {
					continue
				}
				c.held.note(part)
				if err := c.write(part); err != nil {
					return err
				}
			}
			return nil
		}
		c.held.note(data)
	}
	return c.write(data)
}

// letGo ends what the viewer was doing. Callers hold c.mu.
func (c *controllerInput) letGo() error {
	if c.typedIn {
		c.typedIn = false
		c.typing.done(c.viewer.who())
	}
	up := c.held.release()
	if c.gate != nil && len(up) > 0 {
		up, _ = c.gate.process(up)
	}
	if len(up) == 0 {
		return nil
	}
	return c.write(up)
}

func (c *controllerInput) leave() {
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = c.letGo()
}

// setGuacTyping is called once, before the session's user is connected.
func (ls *liveSession) setGuacTyping(t *guacTyping) {
	ls.mu.Lock()
	ls.typing = t
	ls.mu.Unlock()
}

func (ls *liveSession) guacTyping() *guacTyping {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.typing
}
