package main

import (
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

func newTestKasmWriter(send func(tunnel.RecWriteRequest) (int, error), capBytes int) *kasmRecWriter {
	return newKasmRecWriter(send, nil, "acme", "k1", "site1", "user1", "host1", capBytes)
}

func TestKasmRecWriterFlushesToConnector(t *testing.T) {
	rec := &sendRecorder{}
	w := newTestKasmWriter(rec.send, 1<<20)
	w.Write([]byte(strings.Repeat("A", recFlushBytes+1)))
	if rec.count() != 1 {
		t.Fatalf("want one chunk, got %d", rec.count())
	}
	got := rec.reqs[0]
	if got.Format != "video" {
		// The connector stores by format; "guac" here would mis-assemble on replay.
		t.Fatalf("want format video, got %q", got.Format)
	}
	if got.TenantID != "acme" || got.RecordingKey != "k1" {
		t.Fatalf("chunk lost its addressing: %+v", got)
	}
}

func TestKasmRecWriterStopsAtSizeCapAndSaysSo(t *testing.T) {
	rec := &sendRecorder{}
	spy := &indexSpy{}
	w := newKasmRecWriter(rec.send, &recIndexReporter{send: spy.send, format: "video"},
		"acme", "k1", "site1", "user1", "host1", 10) // 10-byte cap
	w.Write([]byte(strings.Repeat("A", recFlushBytes+1)))
	w.Write([]byte(strings.Repeat("B", recFlushBytes+1)))
	if rec.count() != 1 {
		t.Fatalf("expected exactly 1 chunk before the cap, got %d", rec.count())
	}
	var marked int
	for _, b := range spy.bodies {
		if strings.Contains(b, `"truncated":true`) {
			marked++
		}
	}
	if marked != 1 {
		t.Fatalf("want exactly one truncated report, got %d", marked)
	}
}

func TestKasmRecWriterWithZeroCapNeverStops(t *testing.T) {
	rec := &sendRecorder{}
	w := newTestKasmWriter(rec.send, 0)
	for i := 0; i < 4; i++ {
		w.Write([]byte(strings.Repeat("A", recFlushBytes+1)))
	}
	if rec.count() != 4 {
		t.Fatalf("cap 0 must mean unlimited: want 4 chunks, got %d", rec.count())
	}
}

func TestKasmRecWriterSurvivesSendFailure(t *testing.T) {
	rec := &sendRecorder{err: errors.New("connector offline")}
	w := newTestKasmWriter(rec.send, 1<<20)
	w.Write([]byte(strings.Repeat("A", recFlushBytes+1)))
	w.Write([]byte(strings.Repeat("A", recFlushBytes+1)))
	if rec.count() != 2 {
		t.Fatalf("writer stopped after a failed send: %d attempts", rec.count())
	}
}

func TestSendFinalizedVideoGoesToTheConnector(t *testing.T) {
	rec := &sendRecorder{}
	sendFinalizedVideo(rec.send, "acme", "k1", 4, []byte("webm"))
	if rec.count() != 1 {
		t.Fatalf("want one chunk, got %d", rec.count())
	}
	if rec.reqs[0].Seq != 4 || rec.reqs[0].Format != "video" {
		t.Fatalf("finalized chunk wrong: %+v", rec.reqs[0])
	}
}

func TestSendFinalizedVideoToleratesNilSend(t *testing.T) {
	// The finalize path runs after the session ends; a torn-down recorder must not
	// panic the goroutine.
	sendFinalizedVideo(nil, "acme", "k1", 0, []byte("x"))
}

func TestASessionWaitsForItsRecordingToRun(t *testing.T) {
	old := kasmRecordingStart
	kasmRecordingStart = 300 * time.Millisecond
	defer func() { kasmRecordingStart = old }()
	start := func(answer string, hangUp bool) (io.Reader, error) {
		us, host := net.Pipe()
		t.Cleanup(func() { us.Close(); host.Close() })
		go func() {
			_, _ = host.Read(make([]byte, 4096))
			_, _ = io.WriteString(host, answer)
			if hangUp {
				_ = host.Close()
			}
		}()
		return startKasmRecording(us, "GET /session/x/rec HTTP/1.0\r\n\r\n")
	}
	for name, c := range map[string]struct {
		answer string
		hangUp bool
	}{
		"no answer":            {"", true},
		"refused":              {"HTTP/1.0 404 Not Found\r\n\r\n{}", true},
		"capture failed":       {"HTTP/1.0 200 OK\r\n\r\n", true},
		"capture says nothing": {"HTTP/1.0 200 OK\r\n\r\n", false},
	} {
		if v, err := start(c.answer, c.hangUp); err == nil || v != nil {
			t.Errorf("%s: taken for a recording", name)
		}
	}
	v, err := start("HTTP/1.0 200 OK\r\nContent-Type: video/webm\r\n\r\nwebm-bytes", true)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(v); string(b) != "webm-bytes" {
		t.Fatalf("the video lost bytes: %q", b)
	}
}
