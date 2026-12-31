package main

import (
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// compactDur renders an elapsed duration for a session_close reason: "45s", "12m",
// "1h05m".
func compactDur(d time.Duration) string {
	s := int(d.Seconds())
	if s < 60 {
		return fmt.Sprintf("%ds", s)
	}
	m := s / 60
	if m < 60 {
		return fmt.Sprintf("%dm", m)
	}
	return fmt.Sprintf("%dh%02dm", m/60, m%60)
}

// AuditEvent is one browser-proxy access decision (allow or authenticated
// deny), shipped to the control plane's /api/internal/audit/log for
// durable storage. See BrowserProxy.ServeHTTP for the emit points.
type AuditEvent struct {
	Timestamp time.Time `json:"timestamp"`
	UserID    string    `json:"userId,omitempty"`
	SiteID    string    `json:"siteId,omitempty"`
	Host      string    `json:"host"`
	Method    string    `json:"method"`
	Path      string    `json:"path"`
	Status    int       `json:"status"`
	BytesOut  int64     `json:"bytesOut"`
	Decision  string    `json:"decision"` // "ALLOW" | "DENY"
	Reason    string    `json:"reason,omitempty"`
	ClientIP  string    `json:"clientIp,omitempty"`
	UserAgent string    `json:"userAgent,omitempty"`
	// The workspace the resource belongs to, when known: a session can end after
	// its resource was deleted, and the control plane then can't look it up.
	TenantID string `json:"tenantId,omitempty"`

	tries int // times the control plane refused this one event
}

// AuditQueue is a bounded, in-memory, mutex-protected buffer of AuditEvents
// awaiting flush to the control plane. Enqueue never blocks: once the queue
// is at capacity, the oldest event is dropped to make room for the new one,
// and the drop is counted (Dropped) rather than silently lost. This trades
// audit completeness under sustained overload for a guarantee that the
// browser proxy's hot path never blocks or backpressures on audit I/O.
type AuditQueue struct {
	mu      sync.Mutex
	buf     []AuditEvent
	cap     int
	dropped int64
}

// NewAuditQueue creates a queue holding at most capacity events (minimum 1).
func NewAuditQueue(capacity int) *AuditQueue {
	if capacity < 1 {
		capacity = 1
	}
	return &AuditQueue{cap: capacity}
}

// Enqueue appends ev, dropping the oldest queued event first if the queue
// is already at capacity.
func (q *AuditQueue) Enqueue(ev AuditEvent) {
	if ev.TenantID == "" {
		ev.TenantID = siteTenants.of(ev.SiteID)
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.buf) >= q.cap {
		q.buf = q.buf[1:] // drop oldest
		atomic.AddInt64(&q.dropped, 1)
	}
	q.buf = append(q.buf, ev)
}

// drain removes and returns up to max queued events, oldest first.
func (q *AuditQueue) drain(max int) []AuditEvent {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.buf) == 0 {
		return nil
	}
	if max > len(q.buf) {
		max = len(q.buf)
	}
	out := make([]AuditEvent, max)
	copy(out, q.buf[:max])
	q.buf = q.buf[max:]
	return out
}

// requeue puts events back in front of the queue, oldest first, within its
// capacity: what does not fit is the oldest, and is counted.
func (q *AuditQueue) requeue(evs []AuditEvent) {
	if len(evs) == 0 {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if over := len(evs) + len(q.buf) - q.cap; over > 0 {
		over = min(over, len(evs))
		evs = evs[over:]
		atomic.AddInt64(&q.dropped, int64(over))
	}
	q.buf = append(append(make([]AuditEvent, 0, len(evs)+len(q.buf)), evs...), q.buf...)
}

// Dropped returns the total number of events dropped so far because the
// queue was full, or because the control plane kept refusing them.
func (q *AuditQueue) Dropped() int64 { return atomic.LoadInt64(&q.dropped) }

// auditMaxTries is how often one event is offered to a control plane that
// answers and refuses it (about two minutes) before it is given up, loudly.
const auditMaxTries = 24

// RunAuditFlush periodically drains up to batch events from q and hands them
// to send. It runs until the process exits. Nothing is lost to a control plane
// that is away: a batch that could not be delivered goes back to the front of
// the queue. send returns the indexes the control plane could not store; those
// are offered again on their own account, so one bad event cannot hold up, or
// take with it, the others.
func RunAuditFlush(q *AuditQueue, send func([]AuditEvent) ([]int, error), interval time.Duration, batch int) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for range t.C {
		// Catch up after an outage: keep going while full batches get through.
		for flushAudit(q, send, batch) {
		}
	}
}

// flushAudit sends one batch; true when it was a full one and all of it was stored.
func flushAudit(q *AuditQueue, send func([]AuditEvent) ([]int, error), batch int) bool {
	evs := q.drain(batch)
	if len(evs) == 0 {
		return false
	}
	refused, err := send(evs)
	if err != nil {
		q.requeue(evs)
		return false
	}
	again := make([]AuditEvent, 0, len(refused))
	for _, i := range refused {
		if i < 0 || i >= len(evs) {
			continue
		}
		ev := evs[i]
		if ev.tries++; ev.tries >= auditMaxTries {
			atomic.AddInt64(&q.dropped, 1)
			log.Printf("audit: event given up after %d tries: site=%s user=%s %s %q", ev.tries, ev.SiteID, ev.UserID, ev.Method, ev.Path)
			continue
		}
		again = append(again, ev)
	}
	q.requeue(again)
	return len(evs) == batch && len(refused) == 0
}
