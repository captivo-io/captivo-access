package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/kurtserdar/captivo-access/tunnel"
	"github.com/kurtserdar/captivo-access/tunnel/releasekey"
)

func TestReleaseKeyIsThePublishedOne(t *testing.T) {
	if _, err := releasekey.Parse(releasekey.PEM); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile("../docs/release-keys/cosign.pub")
	if err != nil {
		t.Skip("docs not here")
	}
	if !bytes.Equal(b, releasekey.PEM) {
		t.Fatal("tunnel/releasekey/cosign.pub is not docs/release-keys/cosign.pub")
	}
}

// A real statement: the one released with the updater image of 2.107.0.
func TestCheckBundleOfARelease(t *testing.T) {
	b, err := os.ReadFile("testdata/bundle-2.107.0.json")
	if err != nil {
		t.Fatal(err)
	}
	keys, _ := releasekey.Parse(releasekey.PEM)
	const digest = "sha256:2cb256f057491b08170661879f7a151b01df607e80ce6096287db562ffe5a7bd"
	// This one names the digest only, so it does not say which image it is for.
	if err := checkBundle(b, keys, image2("updater"), digest); !errors.Is(err, releasekey.ErrNoSignature) {
		t.Fatalf("%v", err)
	}
	other, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err := checkBundle(b, []*ecdsa.PublicKey{&other.PublicKey}, image2("updater"), digest); !errors.Is(err, releasekey.ErrWrongKey) {
		t.Fatalf("another key: %v", err)
	}
}

func image2(name string) string { return imagePrefix + "-" + name }

func signBundle(t *testing.T, key *ecdsa.PrivateKey, name, digest string) []byte {
	t.Helper()
	const typ = "application/vnd.in-toto+json"
	payload, _ := json.Marshal(map[string]any{
		"_type": "https://in-toto.io/Statement/v0.1", "predicateType": "https://cyclonedx.org/bom",
		"subject": []any{map[string]any{"name": name, "digest": map[string]string{"sha256": strings.TrimPrefix(digest, "sha256:")}}},
	})
	sum := sha256.Sum256(fmt.Appendf(nil, "DSSEv1 %d %s %d %s", len(typ), typ, len(payload), payload))
	sig, err := ecdsa.SignASN1(rand.Reader, key, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(map[string]any{"dsseEnvelope": map[string]any{
		"payload": payload, "payloadType": typ, "signatures": []any{map[string]string{"sig": base64.StdEncoding.EncodeToString(sig)}},
	}})
	return b
}

func TestVerifyReadsTheRegistry(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	old, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	stranger, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	keys := []*ecdsa.PublicKey{&old.PublicKey, &key.PublicKey}
	name, digest := image2("connector"), "sha256:"+strings.Repeat("1", 64)
	good := signBundle(t, key, name, digest)
	for _, c := range []struct {
		name      string
		bundles   [][]byte
		referrers bool // the registry keeps its own list
		down      bool
		want      error
	}{
		{name: "signed", bundles: [][]byte{good}},
		{name: "signed, found in the registry's list", bundles: [][]byte{good}, referrers: true},
		{name: "signed with the key before", bundles: [][]byte{signBundle(t, old, name, digest)}},
		{name: "signed, among others", bundles: [][]byte{[]byte("{}"), signBundle(t, stranger, name, digest), good}},
		{name: "not signed", want: releasekey.ErrNoSignature},
		{name: "another key", bundles: [][]byte{signBundle(t, stranger, name, digest)}, want: releasekey.ErrWrongKey},
		{name: "another image", bundles: [][]byte{signBundle(t, key, image2("manager"), digest)}, want: releasekey.ErrNoSignature},
		{name: "another digest", bundles: [][]byte{signBundle(t, key, name, "sha256:"+strings.Repeat("2", 64))}, want: releasekey.ErrNoSignature},
		{name: "a changed statement", bundles: [][]byte{bytes.Replace(good, []byte(`"payload":"ey`), []byte(`"payload":"fy`), 1)}, want: releasekey.ErrWrongKey},
		{name: "no registry", down: true, want: errors.New("503")},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			const repo = "/v2/captivo-io/captivo-access-connector"
			index := func() {
				var ms []any
				for i := range c.bundles {
					ms = append(ms, map[string]string{"digest": fmt.Sprintf("sha256:%064d", i+100), "artifactType": bundleType})
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"manifests": ms})
			}
			var i int
			switch p := r.URL.Path; {
			case c.down:
				http.Error(w, "down", http.StatusServiceUnavailable)
			case p == "/token" && r.URL.Query().Get("scope") == "repository:captivo-io/captivo-access-connector:pull":
				_, _ = w.Write([]byte(`{"token":"anon"}`))
			case r.Header.Get("Authorization") != "Bearer anon":
				http.Error(w, "no", http.StatusUnauthorized)
			case p == repo+"/referrers/"+digest && c.referrers:
				index()
			case p == repo+"/manifests/sha256-"+digest[7:] && !c.referrers && len(c.bundles) > 0:
				index()
			case scan(p, repo+"/manifests/sha256:%d", &i) && i >= 100:
				fmt.Fprintf(w, `{"layers":[{"digest":"sha256:%064d"}]}`, i-100+500)
			case scan(p, repo+"/blobs/sha256:%d", &i) && i >= 500:
				_, _ = w.Write(c.bundles[i-500])
			default:
				http.NotFound(w, r)
			}
		}))
		err := newRegistry(srv.URL).verify(context.Background(), keys, name, digest)
		srv.Close()
		switch {
		case c.want == nil && err != nil, c.want != nil && (err == nil || !strings.Contains(err.Error(), c.want.Error())):
			t.Errorf("%s: %v, want %v", c.name, err, c.want)
		}
	}
}

func scan(s, format string, v *int) bool {
	n, err := fmt.Sscanf(s, format, v)
	return n == 1 && err == nil
}

// Nothing on the host changes unless every image carries a release signature.
func TestUpdate_NeedsReleaseSignatures(t *testing.T) {
	for _, c := range []struct{ name, env, value, want string }{
		{"an image without one", "FAIL_VERIFY", "kasm-browser", "captivo-access-kasm-browser:2.41.0 could not be verified; nothing was changed: it has no release signature"},
		{"the updater without one", "FAIL_VERIFY", "captivo-access-updater@", "captivo-access-updater:2.41.0 could not be verified"},
		{"another version's", "FAKE_LABEL", "2.30.0", `it is signed as version "2.30.0"`},
		{"an image loaded by hand", "FAKE_LOADED", "1", "not downloaded from the registry"},
	} {
		r := newRig(t)
		t.Setenv(c.env, c.value)
		r.mark("2.40.0")
		r.request(tunnel.HostRequest{ID: id, Action: "update", Version: "2.41.0", Ready: true})
		r.u.step()
		if st := r.status(); st.State != "failed" || !strings.Contains(st.Detail, c.want) {
			t.Errorf("%s: %+v", c.name, st)
		}
		if calls := r.calls(); strings.Contains(calls, "run -d") || strings.Contains(calls, "\ntag ") || strings.Contains(calls, "rm -f") {
			t.Errorf("%s: the host was changed:\n%s", c.name, calls)
		}
		t.Setenv(c.env, "")
	}
}

func TestUpdate_ChecksSignaturesOutsideTheUpdater(t *testing.T) {
	r := newRig(t)
	t.Setenv("FAKE_PROXY", "http://proxy.example:3128")
	r.u.self += "@" + keptID
	r.mark("2.40.0")
	r.request(tunnel.HostRequest{ID: id, Action: "update", Version: "2.41.0", Ready: true})
	r.u.step()
	runs := 0
	for _, line := range strings.Split(r.calls(), "\n") {
		if !strings.Contains(line, verifyCommand) {
			continue
		}
		runs++
		if strings.Contains(line, dockerSock) || strings.Contains(line, " -v ") {
			t.Errorf("the container on the network was given a volume: %s", line)
		}
		if !strings.Contains(line, "-e HTTPS_PROXY=http://proxy.example:3128") || strings.Contains(line, "NO_PROXY") || !strings.Contains(line, " "+r.u.self+" ") {
			t.Errorf("%s", line)
		}
	}
	if runs != 4 {
		t.Errorf("%d images checked, want 4:\n%s", runs, r.calls())
	}
	// An uninstall names the updater's other versions by its tag.
	r.request(tunnel.HostRequest{ID: "act_2", Action: "uninstall", Ready: true})
	r.u.step()
	if !strings.Contains(r.calls(), "-e UPDATER_IMAGE="+image("updater", "2.41.0")+" ") {
		t.Errorf("uninstall:\n%s", r.calls())
	}
}

// Without the images kept on the host, a rollback must not go and find some.
func TestKeptImageIsOnlyTheHosts(t *testing.T) {
	r := newRig(t)
	if got := r.u.keptImage("connector"); got != keptID {
		t.Errorf("kept = %q", got)
	}
	t.Setenv("FAIL_INSPECT", "kasm-browser:rollback")
	if got := r.u.keptImage("kasm-browser"); got != noImage {
		t.Errorf("missing = %q", got)
	}
}
