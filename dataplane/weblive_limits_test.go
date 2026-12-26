package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func held(h *WebLiveHub) (streams, bytes int) {
	for _, s := range h.streams {
		bytes += s.size()
	}
	return len(h.streams), bytes
}

func TestWebLiveHub_OnePersonsPagesCannotFillTheMemory(t *testing.T) {
	h := NewWebLiveHub()
	big := `{"type":3,"d":"` + strings.Repeat("x", 4<<20) + `"}`
	for i := range 60 {
		h.Feed("u1", "s1", "app", batch(fmt.Sprintf("tab%d", i), `{"type":4}`, big))
		h.Feed("u1", "s1", "app", []byte(fmt.Sprintf(`{"recordingKey":"text%d","text":"%s"}`, i, strings.Repeat("y", 4<<20))))
	}
	if n, b := held(h); n > webLiveUserStreams || b > webLiveUserBytes {
		t.Fatalf("holds %d streams, %d bytes", n, b)
	}
	// Very many tiny events cost more than their bytes.
	tiny := NewWebLiveHub()
	for i := range 40 {
		tiny.Feed("u1", "s1", "app", batch(fmt.Sprintf("t%d", i), strings.TrimSuffix(strings.Repeat("0,", 200_000), ",")))
	}
	if _, b := held(tiny); b > webLiveUserBytes {
		t.Fatalf("holds %d bytes", b)
	}
	// Somebody else's tab is still kept.
	h.Feed("u2", "s1", "app", batch("other", `{"type":4}`, `{"type":2}`))
	if _, page, _, cancel, ok := h.Subscribe("other"); !ok || len(page) != 2 {
		t.Fatal("another person's page is not kept")
	} else {
		cancel()
	}
}

func TestWebLiveHub_AWatchedTabIsNotGivenUpForNewOnes(t *testing.T) {
	h := NewWebLiveHub()
	h.Feed("u1", "s1", "app", batch("watched", `{"type":4}`))
	_, _, _, cancel, _ := h.Subscribe("watched")
	defer cancel()
	for i := range 2 * webLiveUserStreams {
		h.Feed("u1", "s1", "app", batch(fmt.Sprintf("tab%d", i), `{"type":4}`))
	}
	if h.Viewers("watched") != 1 {
		t.Fatal("the watched tab is gone")
	}
}

func TestWebLiveHub_SweepLetsGoOfClosedTabs(t *testing.T) {
	h := NewWebLiveHub()
	now := time.Now()
	h.now = func() time.Time { return now }
	h.Feed("u1", "s1", "app", batch("old", `{"type":4}`))
	now = now.Add(webLiveIdle + time.Second)
	h.Feed("u1", "s1", "app", batch("new", `{"type":4}`))
	h.Sweep()
	if _, ok := h.streams["old"]; ok || h.streams["new"] == nil {
		t.Fatalf("streams = %v", h.streams)
	}
}

func TestPageRecordingKeysCannotNameADirectory(t *testing.T) {
	var o recKeyOwners
	for _, k := range []string{".", "..", ".erased", "a/b", "a..b", strings.Repeat("a", 129)} {
		if o.claim("t", "u", "s", []byte(`{"recordingKey":"`+k+`"}`)) {
			t.Errorf("%q was taken", k)
		}
	}
	if !o.claim("t", "u", "s", []byte(`{"recordingKey":"0b9b6a0e-1f0c-4a57-8f0e-0a3a2d1c9b77"}`)) || !o.claim("t", "u", "s", []byte(`{"recordingKey":"17000000000000.123"}`)) {
		t.Error("the recorder's own keys must pass")
	}
}
