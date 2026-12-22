package main

import (
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func testKey() []byte { return []byte("0123456789abcdef0123456789abcdef") }

func grepTree(t *testing.T, root, needle string) bool {
	t.Helper()
	found := false
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if bytes.Contains(b, []byte(needle)) {
			found = true
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	return found
}

func TestStoreRoundTripsAChunk(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	n, err := s.Append("t1", "rec-1", "guac", 0, []byte("hello guac"))
	if err != nil {
		t.Fatalf("append: %v", err)
	}
	if n != len("hello guac") {
		t.Fatalf("want %d bytes written, got %d", len("hello guac"), n)
	}
	got, err := s.Read("t1", "rec-1", "guac", 0)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if len(got) != 1 || string(got[0].Data) != "hello guac" {
		t.Fatalf("round trip lost data: %+v", got)
	}
}

func TestStoreEncryptsOnDisk(t *testing.T) {
	root := t.TempDir()
	s := newRecStore(root, testKey())
	if _, err := s.Append("t1", "rec-1", "guac", 0, []byte("SUPERSECRET")); err != nil {
		t.Fatalf("append: %v", err)
	}
	// The plaintext must not appear anywhere under the store root. This is the
	// assertion that makes the whole design meaningful.
	if grepTree(t, root, "SUPERSECRET") {
		t.Fatal("plaintext found on disk")
	}
}

func TestStoreReadsFromSeqOnward(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	for i, part := range []string{"a", "b", "c"} {
		if _, err := s.Append("t1", "rec-1", "guac", i, []byte(part)); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}
	got, err := s.Read("t1", "rec-1", "guac", 1)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var b strings.Builder
	for _, c := range got {
		b.WriteString(string(c.Data))
	}
	if b.String() != "bc" {
		t.Fatalf("want bc, got %q", b.String())
	}
}

func TestStoreIsolatesTenants(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "rec-1", "guac", 0, []byte("tenant one")); err != nil {
		t.Fatalf("append: %v", err)
	}
	got, err := s.Read("t2", "rec-1", "guac", 0)
	if err == nil && len(got) != 0 {
		// Same recordingKey under a different tenant must not resolve.
		t.Fatalf("tenant leak: %+v", got)
	}
}

func TestStoreRejectsPathTraversal(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("../../etc", "rec", "guac", 0, []byte("x")); err == nil {
		t.Fatal("want error for a traversing tenant id")
	}
	if _, err := s.Append("t1", "../../rec", "guac", 0, []byte("x")); err == nil {
		t.Fatal("want error for a traversing recording key")
	}
}

func TestStorePurgeRemovesOldRecordingsOnly(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "old", "guac", 0, []byte("x")); err != nil {
		t.Fatalf("append: %v", err)
	}
	if _, err := s.Append("t1", "fresh", "guac", 0, []byte("y")); err != nil {
		t.Fatalf("append: %v", err)
	}
	if err := s.setModTimeForTest("t1", "old", time.Now().Add(-48*time.Hour)); err != nil {
		t.Fatalf("age: %v", err)
	}
	removed, err := s.Purge("t1", time.Now().Add(-24*time.Hour))
	if err != nil {
		t.Fatalf("purge: %v", err)
	}
	if removed != 1 {
		t.Fatalf("want 1 removed, got %d", removed)
	}
	if got, _ := s.Read("t1", "fresh", "guac", 0); len(got) != 1 {
		t.Fatal("purge removed a fresh recording")
	}
}

func TestStoreTotalPlaintextBytes(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	for i, part := range []string{"aaa", "bb", "c"} {
		if _, err := s.Append("t1", "rec-1", "guac", i, []byte(part)); err != nil {
			t.Fatalf("append: %v", err)
		}
	}
	// A Range response needs the PLAINTEXT length, not the sealed size on disk:
	// the player's byte offsets are over what it receives.
	got, err := s.TotalPlaintextBytes("t1", "rec-1", "guac")
	if err != nil {
		t.Fatalf("total: %v", err)
	}
	if got != 6 {
		t.Fatalf("want 6, got %d", got)
	}
}

func TestStoreReadRangeSlicesAcrossChunks(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	for i, part := range []string{"abc", "def", "ghi"} {
		if _, err := s.Append("t1", "rec-1", "guac", i, []byte(part)); err != nil {
			t.Fatalf("append: %v", err)
		}
	}
	// bytes 2..5 inclusive of "abcdefghi" is "cdef" -- it must span three chunks'
	// worth of arithmetic: tail of #0, all of #1, nothing of #2.
	got, err := s.ReadRange("t1", "rec-1", "guac", 2, 5)
	if err != nil {
		t.Fatalf("range: %v", err)
	}
	if string(got) != "cdef" {
		t.Fatalf("want cdef, got %q", got)
	}
}

func TestStoreReadRangeClampsToTheEnd(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "rec-1", "guac", 0, []byte("abc")); err != nil {
		t.Fatalf("append: %v", err)
	}
	// A player may ask for more than exists (open-ended Range); clamping beats
	// erroring, which would show as a broken video.
	got, err := s.ReadRange("t1", "rec-1", "guac", 1, 999)
	if err != nil {
		t.Fatalf("range: %v", err)
	}
	if string(got) != "bc" {
		t.Fatalf("want bc, got %q", got)
	}
}

func TestStoreReadRangeRejectsAnInvertedRange(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "rec-1", "guac", 0, []byte("abc")); err != nil {
		t.Fatalf("append: %v", err)
	}
	if _, err := s.ReadRange("t1", "rec-1", "guac", 5, 2); err == nil {
		t.Fatal("want an error for from > to")
	}
}

func TestStoreRefusesAnEmptyTenantEverywhere(t *testing.T) {
	// This is the real enforcement behind applyRecordingPolicy's fail-fast: an empty
	// tenant must never resolve to a path, or a sweep would walk the whole store
	// root and a purge would delete across tenants.
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("", "k", "guac", 0, []byte("x")); err == nil {
		t.Fatal("Append accepted an empty tenant")
	}
	if _, err := s.Purge("", time.Now()); err == nil {
		t.Fatal("Purge accepted an empty tenant")
	}
	if err := s.Delete("", "k"); err == nil {
		t.Fatal("Delete accepted an empty tenant")
	}
	if _, err := s.ReadRange("", "k", "guac", 0, 1); err == nil {
		t.Fatal("ReadRange accepted an empty tenant")
	}
}

// One recording key, two concurrent writers, each numbering its chunks from zero.
// This is not hypothetical: dataplane/guactunnel.go starts a recWriter for the guac
// instruction stream and a keyWriter for keystrokes under the SAME key, and both
// begin at seq 0. When a chunk was addressed by seq alone they overwrote each other
// file for file -- the player received keystroke JSON where guac instructions should
// have been and never started, showing "Loading..." forever.
func TestStreamsUnderOneKeyDoNotOverwriteEachOther(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	guac := []byte("4.size,1.0,4.1024,3.768;")
	keys := []byte(`[{"atMs":7,"kind":"command","text":"sudo bash"}]` + "\n")

	for i, part := range []string{"g0", "g1"} {
		if _, err := s.Append("t1", "rec-1", "guac", i, []byte(part)); err != nil {
			t.Fatalf("guac seed: %v", err)
		}
	}
	if _, err := s.Append("t1", "rec-1", "guac", 2, guac); err != nil {
		t.Fatalf("guac seed: %v", err)
	}
	if _, err := s.Append("t1", "rec-1", "keys", 0, keys); err != nil {
		t.Fatalf("keys seed: %v", err)
	}

	gotGuac, err := s.Read("t1", "rec-1", "guac", 0)
	if err != nil {
		t.Fatalf("read guac: %v", err)
	}
	var joined []byte
	for _, c := range gotGuac {
		joined = append(joined, c.Data...)
	}
	if string(joined) != "g0g1"+string(guac) {
		t.Fatalf("guac stream corrupted by the keystroke writer: %q", joined)
	}

	gotKeys, err := s.Read("t1", "rec-1", "keys", 0)
	if err != nil {
		t.Fatalf("read keys: %v", err)
	}
	if len(gotKeys) != 1 || string(gotKeys[0].Data) != string(keys) {
		t.Fatalf("keystroke stream corrupted by the guac writer: %+v", gotKeys)
	}
}

// Erasure must take every stream with it. Addressing streams by a separate
// recording key (rec-1 plus rec-1:keys, say) would have been a one-line fix and
// would have left the keystroke log -- the most sensitive thing recorded here --
// on disk after the recording it belongs to was erased.
func TestDeleteRemovesEveryStreamOfARecording(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "rec-1", "guac", 0, []byte("frames")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Append("t1", "rec-1", "keys", 0, []byte(`[{"atMs":1,"text":"secret"}]`)); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete("t1", "rec-1"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	for _, format := range []string{"guac", "keys"} {
		got, _ := s.Read("t1", "rec-1", format, 0)
		if len(got) != 0 {
			t.Errorf("%s stream survived erasure: %+v", format, got)
		}
	}
}

// A format arrives over the tunnel like the other segments, so it is untrusted.
func TestAppendRejectsATraversingFormat(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "rec-1", "../../etc", 0, []byte("x")); err == nil {
		t.Fatal("want an error for a traversing format")
	}
	if _, err := s.Append("t1", "rec-1", "", 0, []byte("x")); err == nil {
		t.Fatal("want an error for an empty format")
	}
}

// Bytes underpins disk accounting, and a recording's cost is every stream it holds.
func TestBytesCountsEveryStream(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "rec-1", "guac", 0, []byte("aaaa")); err != nil {
		t.Fatal(err)
	}
	guacOnly, err := s.Bytes("t1", "rec-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Append("t1", "rec-1", "keys", 0, []byte("bbbb")); err != nil {
		t.Fatal(err)
	}
	both, err := s.Bytes("t1", "rec-1")
	if err != nil {
		t.Fatal(err)
	}
	if both <= guacOnly {
		t.Fatalf("keystroke stream not counted: guac=%d both=%d", guacOnly, both)
	}
}

func TestStoreCompressesEveryStreamButVideo(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	text := bytes.Repeat([]byte("4.sync,13.1794906676715;"), 400)
	for _, f := range []string{"guac", "rrweb", "keys", "video"} {
		if n, err := s.Append("t1", "r", f, 0, text); err != nil || n != len(text) {
			t.Fatalf("%s: append n=%d err=%v", f, n, err)
		}
		d, _ := s.dir("t1", "r", f)
		set, _ := chunkFiles(d)
		if len(set.all) != 1 || set.all[0].compressed != (f != "video") {
			t.Fatalf("%s: chunks %+v", f, set.all)
		}
		if f != "video" && set.all[0].sealed >= int64(len(text)) {
			t.Fatalf("%s: %d bytes on disk for %d of text", f, set.all[0].sealed, len(text))
		}
		got, _ := s.Read("t1", "r", f, 0)
		if len(got) != 1 || !bytes.Equal(got[0].Data, text) {
			t.Fatalf("%s: did not read back", f)
		}
		if total, _ := s.TotalPlaintextBytes("t1", "r", f); total != int64(len(text)) {
			t.Fatalf("%s: total %d, want %d", f, total, len(text))
		}
	}
}

func TestStoreReadsRawChunksFromBeforeCompression(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "r", "guac", 1, bytes.Repeat([]byte("b"), 500)); err != nil {
		t.Fatal(err)
	}
	// Seq 0 as an older connector wrote it: sealed, not compressed.
	d, _ := s.dir("t1", "r", "guac")
	sealed, _ := s.seal([]byte("raw-zero;"))
	if err := os.WriteFile(filepath.Join(d, "0.bin"), sealed, 0o600); err != nil {
		t.Fatal(err)
	}
	var all []byte
	if err := s.EachChunk("t1", "r", "guac", 0, func(b []byte) error { all = append(all, b...); return nil }); err != nil {
		t.Fatal(err)
	}
	if want := "raw-zero;" + strings.Repeat("b", 500); string(all) != want {
		t.Fatalf("got %q", all)
	}
	if total, _ := s.TotalPlaintextBytes("t1", "r", "guac"); total != int64(len("raw-zero;")+500) {
		t.Fatalf("total %d", total)
	}
}

func TestStoreRewritingASeqLeavesOneAnswer(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	d, _ := s.dir("t1", "r", "guac")
	if _, err := s.Append("t1", "r", "guac", 0, []byte("x")); err != nil { // too short to shrink: raw
		t.Fatal(err)
	}
	long := bytes.Repeat([]byte("y"), 1000)
	if err := s.writeChunk(d, 0, long, true); err != nil { // compressed, as maintenance does
		t.Fatal(err)
	}
	set, _ := chunkFiles(d)
	if len(set.all) != 1 || !set.all[0].compressed {
		t.Fatalf("files %+v", set.all)
	}
	// Both spellings present (a rewrite cut short): the compressed one answers.
	sealed, _ := s.seal([]byte("stale"))
	os.WriteFile(filepath.Join(d, "0.bin"), sealed, 0o600)
	got, _ := s.Read("t1", "r", "guac", 0)
	if len(got) != 1 || !bytes.Equal(got[0].Data, long) {
		t.Fatalf("read %d chunks", len(got))
	}
	if b, _ := s.Bytes("t1", "r"); b <= set.all[0].sealed {
		t.Fatal("Bytes must count every file on disk, the stale one too")
	}
}

func TestStoreIgnoresWorkInProgress(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	if _, err := s.Append("t1", "r", "guac", 0, []byte("a")); err != nil {
		t.Fatal(err)
	}
	rd, _ := s.recDir("t1", "r")
	os.MkdirAll(filepath.Join(rd, ".video.new"), 0o700)
	os.WriteFile(filepath.Join(rd, ".video.new", "0.bin"), make([]byte, 100), 0o600)
	if f := s.Formats("t1", "r"); len(f) != 1 || f[0] != "guac" {
		t.Fatalf("formats %v", f)
	}
}

func TestStoredChunksAreNeverWrittenOver(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	put := func(format string, seq int, text string) error {
		t.Helper()
		n, err := s.Append("t1", "r", format, seq, []byte(text))
		if err == nil && n != len(text) {
			t.Fatalf("%s %d: %d bytes acknowledged", format, seq, n)
		}
		return err
	}
	whole := func(format string) string {
		var out []byte
		_ = s.EachChunk("t1", "r", format, 0, func(b []byte) error { out = append(out, b...); return nil })
		return string(out)
	}
	for _, format := range []string{"rrweb", "keys", "guac", "term"} {
		for _, c := range []struct {
			seq  int
			text string
		}{{0, "a"}, {1, "b"}, {5, "f"}, {0, "a"}, {1, "B"}, {0, strings.Repeat("z", 200)}, {2, "c"}, {5, "f"}} {
			if err := put(format, c.seq, c.text); err != nil {
				t.Fatal(err)
			}
		}
		if got, want := whole(format), "abcfB"+strings.Repeat("z", 200); got != want {
			t.Errorf("%s = %q, want %q", format, got, want)
		}
	}
	if put("keys", -1, "x") == nil || put("keys", maxChunkSeq+1, "x") == nil {
		t.Error("a chunk number out of range was taken")
	}
	// The finished file of an isolated session replaces its live relay, until
	// the session is over.
	for _, text := range []string{"live", "final"} {
		if err := put("video", 0, text); err != nil {
			t.Fatal(err)
		}
	}
	if got := whole("video"); got != "final" {
		t.Errorf("video = %q", got)
	}
	s.MarkComplete("t1", "r")
	if err := put("video", 0, "later"); err != nil || !strings.HasPrefix(whole("video"), "final") {
		t.Errorf("a finished video was written over: %q %v", whole("video"), err)
	}
	// A copy that counts from an old view of the recording is told so.
	if _, err := s.AppendCopy("t1", "r", "keys", 0, []byte("a")); err == nil {
		t.Error("a copy wrote over a stored chunk")
	}
}

func TestAppendsAtOnceKeepEveryChunk(t *testing.T) {
	s := newRecStore(t.TempDir(), testKey())
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := s.Append("t1", "r", "rrweb", i%4, []byte{'0' + byte(i)}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if got, _ := s.Read("t1", "r", "rrweb", 0); len(got) != 40 {
		t.Fatalf("%d of 40 chunks kept", len(got))
	}
}
