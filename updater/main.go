// Command updater runs beside a connector and is the only part of a connector
// host with Docker access. It updates or removes the connector when the console
// asks, and nothing else.
//
// It takes no input from the network (its container has none; a throwaway one
// reads release signatures). The connector
// writes a request into the shared hostctl volume (tunnel.HostRequest); the
// updater reads it, and the most a request can choose is an action and a
// release version. Image names and the commands run are fixed in this image:
// recipe.sh is generated from the same code as the install command the console
// shows (src/lib/connector/repair.ts).
//
// Besides that, every ten minutes it reads the host's own address from a
// throwaway container on the host network (`ip route get`, nothing is sent) and
// puts it in its heartbeat, so the console shows the address the machine has now
// rather than the one it had at install.
//
// An update:
//  1. pulls every image of the requested version first; nothing changes if any
//     pull fails,
//  2. checks each one's release signature (signature.go) and from here on names
//     it by the signed digest; nothing changes if any check fails,
//  3. tags the images the host runs now as :rollback,
//  4. runs recipe.sh from the NEW updater image in a one-shot container, which
//     recreates the connector, guacd, the isolated browser and, last, this
//     updater,
//  5. waits for the new connector to say the data-plane took its tunnel
//     (tunnel.ConnectorMark); whichever updater is alive by then (usually the
//     new one) does the waiting,
//  6. runs the recipe again with the :rollback images if that does not happen
//     within applyTimeout.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// Version is set at build time (-ldflags "-X main.Version=...").
var Version = "dev"

// imagePrefix is where our images live. Keep in step with IMAGE_PREFIX in
// src/lib/images.ts (the TypeScript test reads this line).
const imagePrefix = "ghcr.io/captivo-io/captivo-access"

const (
	runnerName    = "captivo-updater-run"
	selfName      = "captivo-updater"
	dockerSock    = "/var/run/docker.sock"
	recipePath    = "/usr/local/bin/recipe.sh"
	pollEvery     = 3 * time.Second
	beatEvery     = 30 * time.Second
	applyTimeout  = 4 * time.Minute
	runnerMaxWait = 15 * time.Minute
)

var versionRe = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

// The containers an update replaces, and the image each one runs.
var managed = []struct{ container, image string }{
	{"access-connector", "connector"},
	{"captivo-guacd", "guacd"},
	{"captivo-kasm", "kasm-browser"},
}

type updater struct {
	dir    string
	docker string // the docker CLI
	now    func() time.Time
	self   string // this container's image, for runs that keep it

	hostIP   string    // the host's own address, last read
	hostIPAt time.Time // when it was last tried

	beatMu sync.Mutex // a beat comes from the main loop and, during downloads, from keepBeating

	// last is the status this updater set, kept in memory: when the disk is full
	// the file write fails and the file still says "preparing". Without it the
	// next step would guess "stopped while downloading" and hide the real reason.
	last tunnel.HostActionStatus
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == verifyCommand {
		os.Exit(verifyMain(os.Args[2:], os.Stdout))
	}
	log.SetFlags(log.LstdFlags | log.LUTC)
	u := &updater{dir: envOr("HOSTCTL_DIR", "/hostctl"), docker: envOr("DOCKER_BIN", "docker"), now: time.Now}
	u.self = u.selfImage()
	log.Printf("captivo updater %s (image %s), watching %s", Version, u.self, u.dir)
	var lastBeat time.Time
	for {
		if u.now().Sub(lastBeat) >= beatEvery {
			u.beat()
			lastBeat = u.now()
		}
		u.step()
		time.Sleep(pollEvery)
	}
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func image(name, tag string) string { return fmt.Sprintf("%s-%s:%s", imagePrefix, name, tag) }

// ---- the hostctl files ----

func (u *updater) read(name string, v any) bool {
	b, err := os.ReadFile(filepath.Join(u.dir, name))
	return err == nil && json.Unmarshal(b, v) == nil
}

func (u *updater) write(name string, v any) bool {
	b, _ := json.Marshal(v)
	tmp := filepath.Join(u.dir, "."+name+".tmp")
	if err := os.WriteFile(tmp, b, 0o644); err == nil {
		err = os.Rename(tmp, filepath.Join(u.dir, name))
		if err == nil {
			return true
		}
	}
	log.Printf("could not write %s", name)
	return false
}

func (u *updater) stamp() string { return u.now().UTC().Format(time.RFC3339) }

func (u *updater) setStatus(st tunnel.HostActionStatus) {
	st.At = u.stamp()
	u.last = st
	u.write(tunnel.HostStatusFile, st)
	log.Printf("%s %s: %s %s", st.Action, st.ID, st.State, st.Detail)
}

func (u *updater) beat() {
	u.beatMu.Lock()
	defer u.beatMu.Unlock()
	_, err := u.run(10*time.Second, "version", "--format", "{{.Server.Version}}")
	if err == nil {
		u.refreshHostIP()
	}
	u.write(tunnel.UpdaterBeatFile, tunnel.UpdaterBeat{Version: Version, DockerOK: err == nil, HostIP: u.hostIP, At: u.stamp()})
}

// hostIPEvery is how often the host's address is read again. A change is
// picked up within this long; reading it costs one short container run.
const hostIPEvery = 10 * time.Minute

// routeSrc finds the source address in `ip route get` output.
var routeSrc = regexp.MustCompile(`\bsrc ([0-9a-fA-F.:]+)`)

// refreshHostIP asks the host's own network, from a throwaway container on it
// (--network host), which address it would use to reach the network. Nothing
// is sent: the kernel only looks the route up. A failure keeps the last value.
func (u *updater) refreshHostIP() {
	if !u.hostIPAt.IsZero() && u.now().Sub(u.hostIPAt) < hostIPEvery {
		return
	}
	u.hostIPAt = u.now()
	out, err := u.run(30*time.Second, "run", "--rm", "--network", "host", "--entrypoint", "ip", u.self, "route", "get", "192.0.2.1")
	if err != nil {
		return
	}
	if m := routeSrc.FindStringSubmatch(out); m != nil {
		if ip := net.ParseIP(m[1]); ip != nil {
			u.hostIP = ip.String()
		}
	}
}

// ---- docker ----

func (u *updater) run(timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, u.docker, args...).CombinedOutput()
	s := strings.TrimSpace(string(out))
	if err != nil {
		if len(s) > 300 {
			s = s[len(s)-300:]
		}
		return s, fmt.Errorf("docker %s: %v: %s", args[0], err, s)
	}
	return s, nil
}

func (u *updater) selfImage() string {
	if h, err := os.Hostname(); err == nil {
		if img, err := u.run(10*time.Second, "inspect", "-f", "{{.Config.Image}}", h); err == nil && img != "" {
			return img
		}
	}
	if img, err := u.run(10*time.Second, "inspect", "-f", "{{.Config.Image}}", selfName); err == nil && img != "" {
		return img
	}
	return image("updater", "latest")
}

func (u *updater) runnerRunning() bool {
	out, err := u.run(10*time.Second, "inspect", "-f", "{{.State.Running}}", runnerName)
	return err == nil && out == "true"
}

// hostFacts are what the running connector was started with, so the new one
// is started the same way.
func (u *updater) hostFacts() (map[string]string, error) {
	out, err := u.run(10*time.Second, "inspect", "-f", "{{json .Config}}", "access-connector")
	if err != nil {
		return nil, err
	}
	var cfg struct {
		Hostname string
		Env      []string
	}
	if err := json.Unmarshal([]byte(out), &cfg); err != nil {
		return nil, err
	}
	facts := map[string]string{"HOST_NAME": cfg.Hostname}
	for _, kv := range cfg.Env {
		k, v, _ := strings.Cut(kv, "=")
		switch k {
		case "MANAGER_URL", "DATAPLANE_URL", "HOST_IP", "HOST_OS":
			facts[k] = v
		}
	}
	if facts["MANAGER_URL"] == "" || facts["DATAPLANE_URL"] == "" {
		return nil, fmt.Errorf("the connector container has no MANAGER_URL or DATAPLANE_URL")
	}
	return facts, nil
}

// olderVersion reports whether a is an earlier release than b. A b that is not
// a release version (a development build, or no connection yet) is older than none.
func olderVersion(a, b string) bool {
	pa, pb := strings.Split(a, "."), strings.Split(strings.TrimPrefix(b, "v"), ".")
	if len(pa) != 3 || len(pb) != 3 {
		return false
	}
	for i := range pa {
		x, errX := strconv.Atoi(pa[i])
		y, errY := strconv.Atoi(pb[i])
		if errX != nil || errY != nil {
			return false
		}
		if x != y {
			return x < y
		}
	}
	return false
}

// launch starts recipe.sh from runner (an updater image) in a one-shot,
// detached container. Detached on purpose: the recipe replaces this updater's
// container, and an attached client would take the run down with it.
func (u *updater) launch(runner, action string, env map[string]string) error {
	if u.runnerRunning() {
		return fmt.Errorf("another run is still going")
	}
	_, _ = u.run(30*time.Second, "rm", "-f", runnerName)
	args := []string{"run", "-d", "--rm", "--pull=never", "--name", runnerName, "--network", "none", "-v", dockerSock + ":" + dockerSock}
	for k, v := range env {
		args = append(args, "-e", k+"="+v)
	}
	args = append(args, "--entrypoint", "/bin/sh", runner, recipePath, action)
	_, err := u.run(time.Minute, args...)
	return err
}

// keepBeating beats every beatEvery until the returned stop is called. The
// main loop does not beat while a step runs, and a download can take many
// minutes; the connector drops an updater whose beat is older than 90 s.
func (u *updater) keepBeating() (stop func()) {
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(beatEvery)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				u.beat()
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(func() { close(done) }) }
}

// ---- the work ----

func (u *updater) step() {
	var req tunnel.HostRequest
	if !u.read(tunnel.HostRequestFile, &req) || !req.Ready || req.ID == "" {
		return
	}
	var st tunnel.HostActionStatus
	u.read(tunnel.HostStatusFile, &st)
	if st.ID != req.ID {
		u.start(req)
		return
	}
	switch st.State {
	case "preparing":
		// This updater already finished it, but the file did not take the result
		// (a full disk): write what really happened again, once a write can work.
		if u.last.ID == st.ID && u.last.State != "preparing" {
			if u.write(tunnel.HostStatusFile, u.last) {
				log.Printf("%s %s: %s %s", u.last.Action, u.last.ID, u.last.State, u.last.Detail)
			}
			return
		}
		// start runs to completion before the next step, so this updater was
		// stopped while downloading. Nothing was changed; say so rather than guess.
		st.State, st.Detail = "failed", "the updater stopped while downloading; nothing was changed"
		u.setStatus(st)
	case "applying":
		u.verify(req, st)
	case "rolling_back":
		u.verifyRollback(st)
	}
}

func (u *updater) start(req tunnel.HostRequest) {
	st := tunnel.HostActionStatus{ID: req.ID, Action: req.Action, Version: req.Version}
	fail := func(detail string) {
		st.State, st.Detail = "failed", detail
		u.setStatus(st)
	}
	switch req.Action {
	case "uninstall":
		env := map[string]string{
			"CONNECTOR_IMAGE": image("connector", "latest"),
			"GUACD_IMAGE":     image("guacd", "latest"),
			"KASM_IMAGE":      image("kasm-browser", "latest"),
			"UPDATER_IMAGE":   byTag(u.self), // the recipe finds its other versions by name
			"KEEP_DATA":       "0",
		}
		if req.KeepData {
			env["KEEP_DATA"] = "1"
		}
		st.State = "removing"
		u.setStatus(st)
		if err := u.launch(u.self, "uninstall", env); err != nil {
			fail("could not start the removal: " + err.Error())
		}
		return
	case "update":
		if !versionRe.MatchString(req.Version) {
			fail("not a release version")
			return
		}
	default:
		fail("unknown action")
		return
	}

	var mark tunnel.ConnectorMark
	u.read(tunnel.ConnectorMarkFile, &mark)
	st.From = mark.Version
	// An older release brings back what a newer one fixed; its signature is as
	// good as ever, so the signature check alone would let it through.
	if olderVersion(req.Version, mark.Version) {
		fail("this connector runs " + mark.Version + "; an older version is not installed from the console")
		return
	}
	facts, err := u.hostFacts()
	if err != nil {
		fail("could not read the running connector: " + err.Error())
		return
	}
	// "preparing" until the first container is touched: a restart in this state
	// (step) knows nothing on the host has changed yet.
	st.State, st.Detail = "preparing", "downloading "+req.Version
	u.setStatus(st)

	// Everything is downloaded before anything is touched: a registry or disk
	// problem leaves the host exactly as it was.
	targets := map[string]string{
		"CONNECTOR_IMAGE": image("connector", req.Version),
		"GUACD_IMAGE":     image("guacd", req.Version),
		"KASM_IMAGE":      image("kasm-browser", req.Version),
		"UPDATER_IMAGE":   image("updater", req.Version),
	}
	// One image at a time, each named in the status: the console shows which
	// one is downloading, and a status that stops changing is a stuck download.
	// The beat goes on meanwhile; a long download must not look like a gone updater.
	stopBeating := u.keepBeating()
	defer stopBeating()
	order := []string{"connector", "guacd", "kasm-browser", "updater"}
	for i, name := range order {
		img := image(name, req.Version)
		st.Detail = fmt.Sprintf("downloading %s: %s (%d/%d)", req.Version, name, i+1, len(order))
		u.setStatus(st)
		if _, err := u.run(20*time.Minute, "pull", img); err != nil {
			if _, ierr := u.run(10*time.Second, "image", "inspect", img); ierr != nil {
				if strings.Contains(err.Error(), "no space left on device") {
					fail("the host's disk is full (no space left on device) while downloading " + img + "; nothing was changed. Free some space and update again")
					return
				}
				fail("could not download " + img + ": " + err.Error())
				return
			}
		}
	}
	st.Detail = "checking the release signatures of " + req.Version
	u.setStatus(st)
	for key, img := range targets {
		signed, err := u.verified(img, req.Version)
		if err != nil {
			fail("the release signature of " + img + " could not be verified; nothing was changed: " + err.Error())
			return
		}
		targets[key] = signed
	}
	for _, m := range managed {
		id, err := u.run(10*time.Second, "inspect", "-f", "{{.Image}}", m.container)
		if err != nil {
			continue // not on this host (an older install); the recipe adds it
		}
		if _, err := u.run(30*time.Second, "tag", id, image(m.image, "rollback")); err != nil {
			fail("could not keep the current version for a rollback: " + err.Error())
			return
		}
	}

	env := map[string]string{}
	for k, v := range facts {
		env[k] = v
	}
	for k, v := range targets {
		env[k] = v
	}
	st.State, st.Detail = "applying", "replacing containers"
	u.setStatus(st)
	if err := u.launch(targets["UPDATER_IMAGE"], "update", env); err != nil {
		fail("could not start the update: " + err.Error())
	}
}

func (u *updater) markSince(version string, since time.Time) bool {
	var mark tunnel.ConnectorMark
	if !u.read(tunnel.ConnectorMarkFile, &mark) || mark.Version != version {
		return false
	}
	at, err := time.Parse(time.RFC3339, mark.At)
	return err == nil && !at.Before(since.Truncate(time.Second))
}

func (u *updater) verify(req tunnel.HostRequest, st tunnel.HostActionStatus) {
	started, _ := time.Parse(time.RFC3339, st.At)
	if u.markSince(req.Version, started) {
		st.State, st.Detail = "done", ""
		u.setStatus(st)
		for _, m := range managed {
			_, _ = u.run(30*time.Second, "image", "rm", image(m.image, "rollback"))
		}
		u.removeOldVersions(req.Version, st.From)
		_, _ = u.run(5*time.Minute, "image", "prune", "-f", "--filter", "label=org.opencontainers.image.title=captivo-access")
		return
	}
	waited := u.now().Sub(started)
	if waited < applyTimeout || (u.runnerRunning() && waited < runnerMaxWait) {
		return
	}
	// A rollback recreates the containers from the :rollback images; without
	// them it would remove the connector and fail to bring anything back.
	if _, err := u.run(10*time.Second, "image", "inspect", image("connector", "rollback")); err != nil {
		st.State, st.Detail = "failed", req.Version+" did not connect and there is no previous version to go back to"
		u.setStatus(st)
		return
	}
	facts, err := u.hostFacts()
	if err != nil {
		st.State, st.Detail = "failed", "the new version did not connect, and the rollback could not start: "+err.Error()
		u.setStatus(st)
		return
	}
	env := map[string]string{
		"CONNECTOR_IMAGE": u.keptImage("connector"),
		"GUACD_IMAGE":     u.keptImage("guacd"),
		"KASM_IMAGE":      u.keptImage("kasm-browser"),
		"UPDATER_IMAGE":   u.self,
	}
	for k, v := range facts {
		env[k] = v
	}
	st.State, st.Detail = "rolling_back", fmt.Sprintf("%s did not connect within %d minutes", req.Version, int(applyTimeout.Minutes()))
	u.setStatus(st)
	if err := u.launch(u.self, "update", env); err != nil {
		st.State, st.Detail = "failed", st.Detail+"; the rollback could not start: "+err.Error()
		u.setStatus(st)
	}
}

// removeOldVersions removes our images of every version but the one now
// running and the one it replaced, after an update has connected. A tagged
// image is never "dangling", so a plain prune kept every version ever
// installed: eight releases filled a 24 GB disk (2.92.2). Each removal is a
// plain "image rm": Docker refuses an image a container still uses, and only
// our own repositories are touched.
func (u *updater) removeOldVersions(current, previous string) {
	out, err := u.run(30*time.Second, "images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "label=org.opencontainers.image.title=captivo-access")
	if err != nil {
		return
	}
	keep := map[string]bool{current: true, byTag(u.self): true}
	if previous != "" {
		keep[previous] = true
	}
	for _, ref := range strings.Fields(out) {
		repo, tag, ok := strings.Cut(ref, ":")
		if !ok || !strings.HasPrefix(repo, imagePrefix+"-") || tag == "<none>" {
			continue
		}
		if keep[tag] || keep[ref] {
			continue
		}
		_, _ = u.run(30*time.Second, "image", "rm", ref)
	}
}

func (u *updater) verifyRollback(st tunnel.HostActionStatus) {
	started, _ := time.Parse(time.RFC3339, st.At)
	if st.From != "" && u.markSince(st.From, started) {
		st.State = "rolled_back"
		u.setStatus(st)
		return
	}
	waited := u.now().Sub(started)
	if waited < applyTimeout || (u.runnerRunning() && waited < runnerMaxWait) {
		return
	}
	st.State, st.Detail = "failed", st.Detail+"; the previous version did not connect again either"
	u.setStatus(st)
}
