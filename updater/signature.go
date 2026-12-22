package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// The release signature (docs/RELEASE-SIGNING.md). A release signs, for every
// image, a statement that names the image and its digest, and stores it beside
// the image in the registry. An update runs an image only by the digest such a
// statement names, signed with a key this updater carries.
//
// The updater has no network. Reading the statement is the work of a throwaway
// container of its own image on the host's network, which gets neither the
// Docker socket nor any volume:
//
//	updater verify-release IMAGE@sha256:DIGEST

const verifyCommand = "verify-release"

// cosign.pub is a copy of docs/release-keys/cosign.pub (a test compares them).
// It may hold several keys, one after another: a new key goes here a release
// before it is used.
//
//go:embed cosign.pub
var releaseKeysPEM []byte

const (
	maxStatement  = 64 << 20 // the statement carries the image's list of parts
	maxManifest   = 4 << 20
	maxStatements = 16 // looked at for one image
	verifyTimeout = 3 * time.Minute
)

var (
	digestRe       = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	errNoSignature = errors.New("it has no release signature")
	errWrongKey    = errors.New("its signature is not from the release key")
)

func releaseKeys(b []byte) ([]*ecdsa.PublicKey, error) {
	var keys []*ecdsa.PublicKey
	for {
		block, rest := pem.Decode(b)
		if block == nil {
			break
		}
		b = rest
		k, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		ec, ok := k.(*ecdsa.PublicKey)
		if !ok {
			return nil, errors.New("not an ECDSA key")
		}
		keys = append(keys, ec)
	}
	if len(keys) == 0 {
		return nil, errors.New("no release key")
	}
	return keys, nil
}

// verifyMain is the throwaway container's work; the last line it prints is the
// reason when it fails.
func verifyMain(args []string, out io.Writer) int {
	if len(args) != 1 {
		fmt.Fprintln(out, "usage: updater "+verifyCommand+" IMAGE@sha256:DIGEST")
		return 2
	}
	keys, err := releaseKeys(releaseKeysPEM)
	if err != nil {
		fmt.Fprintln(out, err)
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), verifyTimeout-20*time.Second)
	defer cancel()
	name, digest, _ := strings.Cut(args[0], "@")
	host, _, _ := strings.Cut(name, "/")
	for try := 1; ; try++ {
		err = newRegistry("https://"+host).verify(ctx, keys, name, digest)
		if err == nil {
			return 0
		}
		if errors.Is(err, errNoSignature) || errors.Is(err, errWrongKey) || try == 3 || ctx.Err() != nil {
			fmt.Fprintln(out, err)
			return 1
		}
		time.Sleep(time.Duration(try) * 2 * time.Second)
	}
}

type registry struct {
	base   string
	client *http.Client
	token  string
}

// newRegistry reads a registry anonymously, through the proxy in the
// environment. Its certificate is not checked: networks that inspect TLS put
// their own there, and nothing here rests on it. No secret is sent, and what
// comes back counts only when the release key signed it.
func newRegistry(base string) *registry {
	return &registry{base: base, client: &http.Client{Timeout: time.Minute, Transport: &http.Transport{
		Proxy:           http.ProxyFromEnvironment,
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, // #nosec G402 -- see above
	}}}
}

var errNotFound = errors.New("not found")

func (r *registry) get(ctx context.Context, path, accept string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, r.base+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", accept)
	if r.token != "" {
		req.Header.Set("Authorization", "Bearer "+r.token)
	}
	resp, err := r.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("the registry could not be read: %w", err)
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return nil, errNotFound
	default:
		return nil, fmt.Errorf("the registry answered %s", resp.Status)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("the registry could not be read: %w", err)
	}
	if int64(len(b)) > limit {
		return nil, errors.New("the registry's answer is too large")
	}
	return b, nil
}

const (
	ociIndex    = "application/vnd.oci.image.index.v1+json"
	ociManifest = "application/vnd.oci.image.manifest.v1+json"
	bundleType  = "application/vnd.dev.sigstore.bundle.v0.3+json"
)

// verify finds, among the statements stored beside the image, one that names
// it (name, without a tag) and digest and carries a release key's signature.
func (r *registry) verify(ctx context.Context, keys []*ecdsa.PublicKey, name, digest string) error {
	host, repo, ok := strings.Cut(name, "/")
	if !ok || !digestRe.MatchString(digest) {
		return fmt.Errorf("%s@%s is not an image by digest", name, digest)
	}
	b, err := r.get(ctx, "/token?service="+url.QueryEscape(host)+"&scope="+url.QueryEscape("repository:"+repo+":pull"), "application/json", 1<<20)
	if err != nil {
		return err
	}
	var tok struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(b, &tok); err != nil {
		return errors.New("the registry's answer could not be read")
	}
	r.token = tok.Token

	// The registry's own list of what refers to the image, or the tag that
	// stands in for it where a registry keeps none.
	var index struct {
		Manifests []struct {
			Digest       string `json:"digest"`
			ArtifactType string `json:"artifactType"`
		} `json:"manifests"`
	}
	for _, path := range []string{"/referrers/" + digest, "/manifests/" + strings.Replace(digest, ":", "-", 1)} {
		b, err := r.get(ctx, "/v2/"+repo+path, ociIndex, maxManifest)
		if errors.Is(err, errNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if json.Unmarshal(b, &index) == nil && len(index.Manifests) > 0 {
			break
		}
	}
	result := errNoSignature
	seen := 0
	for _, m := range index.Manifests {
		if m.ArtifactType != bundleType || !digestRe.MatchString(m.Digest) {
			continue
		}
		if seen++; seen > maxStatements {
			break
		}
		bundle, err := r.bundle(ctx, repo, m.Digest)
		if errors.Is(err, errNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		switch err := checkBundle(bundle, keys, name, digest); {
		case err == nil:
			return nil
		case errors.Is(err, errWrongKey):
			result = err
		}
	}
	return result
}

func (r *registry) bundle(ctx context.Context, repo, digest string) ([]byte, error) {
	b, err := r.get(ctx, "/v2/"+repo+"/manifests/"+digest, ociManifest, maxManifest)
	if err != nil {
		return nil, err
	}
	var m struct {
		Layers []struct {
			Digest string `json:"digest"`
		} `json:"layers"`
	}
	if json.Unmarshal(b, &m) != nil || len(m.Layers) != 1 || !digestRe.MatchString(m.Layers[0].Digest) {
		return nil, errNotFound
	}
	return r.get(ctx, "/v2/"+repo+"/blobs/"+m.Layers[0].Digest, "*/*", maxStatement)
}

// checkBundle checks one signed statement (an in-toto statement in a DSSE
// envelope): the signature first, then that it is about this image.
func checkBundle(b []byte, keys []*ecdsa.PublicKey, name, digest string) error {
	var bundle struct {
		Envelope struct {
			Payload     string `json:"payload"`
			PayloadType string `json:"payloadType"`
			Signatures  []struct {
				Sig string `json:"sig"`
			} `json:"signatures"`
		} `json:"dsseEnvelope"`
	}
	if err := json.Unmarshal(b, &bundle); err != nil {
		return errNoSignature
	}
	e := bundle.Envelope
	payload, err := base64.StdEncoding.DecodeString(e.Payload)
	if err != nil || e.PayloadType != "application/vnd.in-toto+json" {
		return errNoSignature
	}
	signed := sha256.Sum256(fmt.Appendf(nil, "DSSEv1 %d %s %d %s", len(e.PayloadType), e.PayloadType, len(payload), payload))
	valid := false
	for _, s := range e.Signatures {
		sig, err := base64.StdEncoding.DecodeString(s.Sig)
		if err != nil {
			continue
		}
		for _, k := range keys {
			valid = valid || ecdsa.VerifyASN1(k, signed[:], sig)
		}
	}
	if !valid {
		return errWrongKey
	}
	var statement struct {
		Subject []struct {
			Name   string            `json:"name"`
			Digest map[string]string `json:"digest"`
		} `json:"subject"`
	}
	if json.Unmarshal(payload, &statement) != nil {
		return errNoSignature
	}
	for _, s := range statement.Subject {
		if s.Name == name && "sha256:"+s.Digest["sha256"] == digest {
			return nil
		}
	}
	return errNoSignature
}

// ---- the updater's side ----

// verified returns ref (an image by tag, already on the host) by the digest a
// release signed for it, and checks that it is the version asked for.
func (u *updater) verified(ref, version string) (string, error) {
	repo := strings.TrimSuffix(ref, ":"+version)
	out, err := u.run(10*time.Second, "image", "inspect", "-f", "{{range .RepoDigests}}{{println .}}{{end}}", ref)
	if err != nil {
		return "", err
	}
	digest := ""
	for _, d := range strings.Fields(out) {
		if v, ok := strings.CutPrefix(d, repo+"@"); ok && digestRe.MatchString(v) {
			digest = v
		}
	}
	if digest == "" {
		return "", errors.New("it was not downloaded from the registry, so it has no signature to check")
	}
	args := []string{"run", "--rm", "--pull=never", "--network", "host", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534"}
	for _, kv := range u.proxyEnv() {
		args = append(args, "-e", kv)
	}
	args = append(args, "--entrypoint", "/usr/local/bin/updater", u.self, verifyCommand, repo+"@"+digest)
	if out, err := u.run(verifyTimeout, args...); err != nil {
		if out == "" {
			return "", err
		}
		return "", errors.New(out[strings.LastIndex(out, "\n")+1:])
	}
	byDigest := ref + "@" + digest
	label, err := u.run(10*time.Second, "image", "inspect", "-f", `{{index .Config.Labels "org.opencontainers.image.version"}}`, byDigest)
	if err != nil {
		return "", err
	}
	if label != version {
		return "", fmt.Errorf("it is signed as version %q", label)
	}
	return byDigest, nil
}

// proxyEnv is the proxy the host's Docker downloads through, if any.
func (u *updater) proxyEnv() []string {
	out, err := u.run(10*time.Second, "info", "--format", "HTTP_PROXY={{.HTTPProxy}}\nHTTPS_PROXY={{.HTTPSProxy}}\nNO_PROXY={{.NoProxy}}")
	if err != nil {
		return nil
	}
	var env []string
	for _, kv := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(kv), "="); ok && v != "" && strings.HasSuffix(k, "_PROXY") {
			env = append(env, k+"="+v)
		}
	}
	return env
}

// byTag is an image reference without its digest.
func byTag(ref string) string {
	ref, _, _ = strings.Cut(ref, "@")
	return ref
}

// noImage names nothing: Docker neither has it nor can download it.
var noImage = "sha256:" + hex.EncodeToString(make([]byte, sha256.Size))

// keptImage is the image an update set aside for a rollback, by its id, so that
// it can only be the one on this host.
func (u *updater) keptImage(name string) string {
	id, err := u.run(10*time.Second, "image", "inspect", "-f", "{{.Id}}", image(name, "rollback"))
	if err != nil || !digestRe.MatchString(id) {
		return noImage
	}
	return id
}
