package main

import (
	"encoding/json"
	"sync"
	"time"
)

// WebLiveHub fans a web app session's rrweb events out to admins watching it
// live -- the web app counterpart of guacd's shared connection (gateway) and
// KasmVNC's shared display (isolated).
//
// A web app session has no server-side screen to join: the "screen" is the
// vendor's own browser, and all there is of it here is the event stream the
// recorder posts. So a viewer is sent the current page's Meta + FullSnapshot
// and every event since (enough for rrweb's Replayer to rebuild the page), then
// each new batch as it arrives. Watching is read-only by nature: nothing can be
// sent back into the vendor's browser. Ending the session and revoking access
// work as for the other kinds.
//
// Keyed by recording key (one browser tab). In memory only, like SessionHub.
type WebLiveHub struct {
	mu      sync.Mutex
	streams map[string]*webLiveStream
	now     func() time.Time
}

type webLiveStream struct {
	userID, siteID, host string
	// events since the last Meta (a new page), raw as the recorder sent them.
	page     []json.RawMessage
	pageSize int
	// overflow: the current page outgrew webLiveMaxPage; viewers wait for the next
	// page (the next Meta) rather than receive a page they cannot rebuild.
	overflow bool
	lastSeen time.Time
	subs     map[chan []json.RawMessage]struct{}
	// line: text pieces of one event too big for a body (a large page's full
	// snapshot), gathered until the piece that ends the line. The recorder
	// sends a tab's live bodies one after another, so pieces arrive in order.
	line []byte
}

// size is about what the stream holds in memory: a kept event costs more than
// its bytes, which counts when a page posts very many tiny ones.
func (s *webLiveStream) size() int {
	return s.pageSize + len(s.page)*webLiveEventCost + len(s.line)
}

const (
	webLiveMaxPage = 16 << 20 // bytes kept per tab for a joining viewer
	webLiveIdle    = 2 * time.Minute
	// This process serves every workspace, so what one person's pages, and all
	// of them together, may keep here is limited. Past a limit the tab cannot be
	// joined live until its next page; its recording is not affected.
	webLiveEventCost   = 64
	webLiveUserStreams = 24
	webLiveUserBytes   = 48 << 20
	webLiveTotalBytes  = 512 << 20
	webLiveMaxKey      = 200
	rrwebMeta          = 4
)

func NewWebLiveHub() *WebLiveHub {
	return &WebLiveHub{streams: map[string]*webLiveStream{}, now: time.Now}
}

// Feed takes one recorder batch ({recordingKey, seq, events}) for (user, site).
func (h *WebLiveHub) Feed(userID, siteID, host string, body []byte) {
	if h == nil {
		return
	}
	var batch struct {
		RecordingKey string            `json:"recordingKey"`
		Events       []json.RawMessage `json:"events"`
		Text         string            `json:"text"`
	}
	if err := json.Unmarshal(body, &batch); err != nil || batch.RecordingKey == "" || len(batch.RecordingKey) > webLiveMaxKey || (len(batch.Events) == 0 && batch.Text == "") {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.streams[batch.RecordingKey]
	if s == nil {
		if !h.makeRoom(userID) {
			return
		}
		s = &webLiveStream{subs: map[chan []json.RawMessage]struct{}{}}
		h.streams[batch.RecordingKey] = s
	}
	// The key is the tab's; the identity is the proxy's, never the page's.
	s.userID, s.siteID, s.host, s.lastSeen = userID, siteID, host, h.now()
	userLeft, totalLeft := h.left(userID)
	if batch.Text != "" {
		if len(batch.Text) > min(userLeft, totalLeft) {
			s.drop()
			return
		}
		batch.Events = s.takeLine(batch.Text)
		if len(batch.Events) == 0 {
			return
		}
		userLeft, totalLeft = h.left(userID)
	}
	room := min(userLeft, totalLeft)
	for _, ev := range batch.Events {
		if eventType(ev) == rrwebMeta {
			room += s.pageSize + len(s.page)*webLiveEventCost
			s.page, s.pageSize, s.overflow = nil, 0, false
		}
		if s.overflow {
			continue
		}
		if s.pageSize+len(ev) > webLiveMaxPage || len(ev)+webLiveEventCost > room {
			s.drop()
			continue
		}
		room -= len(ev) + webLiveEventCost
		s.page = append(s.page, ev)
		s.pageSize += len(ev)
	}
	for ch := range s.subs {
		select {
		case ch <- batch.Events:
		default: // a viewer that cannot keep up misses a batch rather than stall the vendor
		}
	}
}

// drop forgets the page kept for a joining viewer, until the next one.
func (s *webLiveStream) drop() {
	s.line, s.page, s.pageSize, s.overflow = nil, nil, 0, true
}

// left is how many more bytes this user's streams, and all streams, may keep.
func (h *WebLiveHub) left(userID string) (user, total int) {
	user, total = webLiveUserBytes, webLiveTotalBytes
	for _, s := range h.streams {
		n := s.size()
		total -= n
		if s.userID == userID {
			user -= n
		}
	}
	return user, total
}

// makeRoom lets this user open one more stream, in place of the one heard from
// longest ago when there are too many. A watched one is never given up.
func (h *WebLiveHub) makeRoom(userID string) bool {
	count, oldest := 0, ""
	for key, s := range h.streams {
		if s.userID != userID {
			continue
		}
		count++
		if len(s.subs) == 0 && (oldest == "" || s.lastSeen.Before(h.streams[oldest].lastSeen)) {
			oldest = key
		}
	}
	if count < webLiveUserStreams {
		return true
	}
	if oldest == "" {
		return false
	}
	delete(h.streams, oldest)
	return true
}

// Sweep lets go of what idle streams hold. It runs on a timer: nobody opening
// the live list must not mean that closed tabs stay in memory.
func (h *WebLiveHub) Sweep() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for key, s := range h.streams {
		if h.now().Sub(s.lastSeen) <= webLiveIdle {
			continue
		}
		if len(s.subs) == 0 {
			delete(h.streams, key)
		} else {
			s.drop()
		}
	}
}

// SweepLoop sweeps every half minute for as long as the process runs.
func (h *WebLiveHub) SweepLoop() {
	for range time.Tick(30 * time.Second) {
		h.Sweep()
	}
}

// takeLine adds one text piece to the line being gathered and, once a piece
// ends it, returns the line's events. A line that outgrows webLiveMaxPage is
// dropped: such a page could not be kept for a joining viewer anyway.
func (s *webLiveStream) takeLine(piece string) []json.RawMessage {
	if len(s.line)+len(piece) > webLiveMaxPage {
		s.line = nil
		s.page, s.pageSize, s.overflow = nil, 0, true
		return nil
	}
	s.line = append(s.line, piece...)
	if piece[len(piece)-1] != '\n' {
		return nil
	}
	var evs []json.RawMessage
	err := json.Unmarshal(s.line, &evs)
	s.line = nil
	if err != nil {
		return nil
	}
	return evs
}

func eventType(ev json.RawMessage) int {
	var t struct {
		Type int `json:"type"`
	}
	_ = json.Unmarshal(ev, &t)
	return t.Type
}

// Subscribe returns the current page so far and a channel of what follows.
// ok is false when the tab is unknown or idle.
func (h *WebLiveHub) Subscribe(key string) (siteID string, page []json.RawMessage, ch chan []json.RawMessage, cancel func(), ok bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.streams[key]
	if s == nil || h.now().Sub(s.lastSeen) > webLiveIdle {
		return "", nil, nil, nil, false
	}
	ch = make(chan []json.RawMessage, 64)
	s.subs[ch] = struct{}{}
	page = append([]json.RawMessage(nil), s.page...)
	return s.siteID, page, ch, func() {
		h.mu.Lock()
		delete(s.subs, ch)
		h.mu.Unlock()
	}, true
}

// LiveKeys maps (user, site) to the most recently active tab key, for the live
// list's Watch link. Idle streams are pruned on the way.
func (h *WebLiveHub) LiveKeys() map[string]string {
	out := map[string]string{}
	if h == nil {
		return out
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	best := map[string]time.Time{}
	for key, s := range h.streams {
		if h.now().Sub(s.lastSeen) > webLiveIdle {
			if len(s.subs) == 0 {
				delete(h.streams, key)
			}
			continue
		}
		k := s.userID + webKeySep + s.siteID
		if s.lastSeen.After(best[k]) {
			best[k], out[k] = s.lastSeen, key
		}
	}
	return out
}

// Viewers is the number of admins watching a tab.
func (h *WebLiveHub) Viewers(key string) int {
	if h == nil {
		return 0
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if s := h.streams[key]; s != nil {
		return len(s.subs)
	}
	return 0
}
