package main

import (
	"encoding/json"
	"log"
	"regexp"
	"strings"
	"sync"
	"time"
)

// A web app page makes up its own recording key and posts its events under it.
// The first user and resource to post under a key own it: nobody else can add
// to that recording, whoever tells them the key.

const (
	recKeyTTL = 24 * time.Hour
	recKeyMax = 100_000
)

// pageRecordingKey is what a key a page made up may look like. It becomes a
// directory name on the connector, so it never starts with a dot.
var pageRecordingKey = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

type recKeyOwner struct {
	userID, siteID string
	seen           time.Time
}

type recKeyOwners struct {
	mu sync.Mutex
	m  map[string]recKeyOwner
}

// claim says whether this user may post body under the recording key it names.
func (o *recKeyOwners) claim(tenantID, userID, siteID string, body []byte) bool {
	var b struct {
		RecordingKey string `json:"recordingKey"`
	}
	if json.Unmarshal(body, &b) != nil || !pageRecordingKey.MatchString(b.RecordingKey) || strings.Contains(b.RecordingKey, "..") {
		return false
	}
	now := time.Now()
	k := tenantID + "\x00" + b.RecordingKey
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.m == nil {
		o.m = map[string]recKeyOwner{}
	}
	cur, known := o.m[k]
	if known && (cur.userID != userID || cur.siteID != siteID) {
		log.Printf("recording: user=%s site=%s posted under a recording of another user or resource, refused", userID, siteID)
		return false
	}
	if !known && len(o.m) >= recKeyMax {
		for key, e := range o.m {
			if now.Sub(e.seen) > recKeyTTL {
				delete(o.m, key)
			}
		}
		for key := range o.m { // still full: any of them, the map must not grow
			if len(o.m) < recKeyMax {
				break
			}
			delete(o.m, key)
		}
	}
	o.m[k] = recKeyOwner{userID: userID, siteID: siteID, seen: now}
	return true
}
