// Samba AD's own TLS certificate carries a negative serial number, which Go
// refuses to parse since 1.23; password rotation reaches Samba DCs over LDAPS
// (rotate_ad.go). This only relaxes parsing, not verification.
//go:debug x509negativeserial=1

// Command connector is the captivo-access connector agent: it runs inside
// the customer's data center, enrolls with the Manager using a pairing code,
// dials out to the data-plane over WSS, and proxies HTTP requests to
// internal targets the Manager routes to it, optionally constrained by
// ALLOWED_TARGETS. The connector never accepts inbound connections.
package main

import (
	"context"
	"log"
	"os"
	"strings"
)

func main() {
	os.Exit(runCLI(os.Args[1:]))
}

// runConnector is the connector itself: it returns only on a fatal error.
func runConnector() {
	// Initial threshold from env; the Manager can override it live via policy.
	setLogLevel(envOr("LOG_LEVEL", "info"))

	// The install command mounts guacd's drive volume at /drive; prune old
	// per-session dirs. No-op when the volume isn't mounted (directory absent).
	startDriveCleanup("/drive")

	managerURL := os.Getenv("MANAGER_URL")
	dataplaneURL := os.Getenv("DATAPLANE_URL")
	tokenFile := envOr("TOKEN_FILE", dataPath("token"))
	// Recording bytes stay on this host. The key is generated here and never
	// leaves: that is what makes "the operator cannot read recordings" true
	// rather than a claim.
	recKeyFile := envOr("RECORDING_KEY_FILE", dataPath("recording.key"))
	recDir := envOr("RECORDING_DIR", dataPath("recordings"))
	recKey, err := loadOrCreateRecKey(recKeyFile)
	if err != nil {
		// Fail loud at boot: a connector that cannot key its store would accept
		// sessions and silently drop their recordings.
		log.Fatalf("recording key: %v", err)
	}
	store := newRecStore(recDir, recKey)
	vk, err := loadOrCreateVaultKey(envOr("VAULT_KEY_FILE", dataPath("vault.key")))
	if err != nil {
		// Same reasoning as the recording key: never run with a replaced key.
		log.Fatalf("vault key: %v", err)
	}
	vaultKey = vk
	// The post-quantum half of the hybrid cv2 seal, kept beside the vault key
	// and, like it, never replaced.
	kem, err := loadOrCreateVaultKem(envOr("VAULT_KEM_KEY_FILE", dataPath("vault-mlkem.key")))
	if err != nil {
		log.Fatalf("vault ML-KEM key: %v", err)
	}
	registerVaultKem(vk, kem)
	ca, err := loadOrCreateSSHCA(envOr("SSH_CA_KEY_FILE", dataPath("ssh-ca.key")))
	if err != nil {
		log.Fatalf("ssh CA key: %v", err)
	}
	sshCA = ca
	// Warn loudly if the store will not outlive the container. Recordings are no
	// longer held by the control plane, so if this volume is lost nobody has a copy.
	if warn := recordingVolumeWarning(recDir); warn != "" && !standalone {
		log.Printf("WARNING: %s", warn)
	}
	// The enrollment pairing code and the long-lived connector token travel over
	// these URLs; a plaintext scheme exposes them on the wire. Warn loudly but
	// don't exit — local/test setups may legitimately use http/ws.
	warnInsecureURL("MANAGER_URL", managerURL)
	warnInsecureURL("DATAPLANE_URL", dataplaneURL)

	allow, err := ParseAllowedTargets(os.Getenv("ALLOWED_TARGETS"))
	if err != nil {
		logError("invalid ALLOWED_TARGETS: %v", err)
		os.Exit(1)
	}

	providerAllow = allow
	// Administrator rights a stopped connector left behind are taken away now (elevate_journal.go).
	go recoverElevations(allow)
	token := readToken(tokenFile)
	if token == "" {
		pairCode := os.Getenv("PAIR_CODE")
		if pairCode == "" {
			logError("no stored token and no PAIR_CODE set")
			os.Exit(1)
		}
		token, err = enroll(managerURL, pairCode, tokenFile)
		if err != nil {
			logError("enroll failed: %v", err)
			os.Exit(1)
		}
		logInfo("enrolled and stored token")
	}

	logInfo("connector starting (version %s)", Version)
	go logHeartbeat()
	// The install command mounts guacd's log volume at /guaclog; tail guacd's
	// log so the console can show it. When the volume isn't mounted /guaclog is
	// absent and the tail never starts (guacdLogRing stays empty).
	if _, err := os.Stat("/guaclog"); err == nil {
		go tailGuacdLog("/guaclog/guacd.log")
	}
	// The install command mounts the isolated-browser log volume at /kasmlog;
	// tail the broker log so the console can show it. Absent when unmounted.
	if _, err := os.Stat("/kasmlog"); err == nil {
		go tailKasmLog("/kasmlog/kasm.log")
	}
	// Recordings of ended sessions: video for RDP/VNC, compression, repair of
	// cut-off isolated-browser videos (see recmaint.go).
	if tools := findMediaTools(); tools != nil {
		recMaintenance = newRecMaint(store, tools)
	} else {
		logWarn("recording maintenance: no video encoder %s; recordings are kept as written", map[bool]string{true: "on this host", false: "in this image"}[standalone])
		recMaintenance = newRecMaint(store, nil)
	}
	go recMaintenance.run(context.Background())
	// The isolated browser's only way out (see egress.go).
	// Nothing to serve it to on a program install (no isolated browser).
	if listen := envOr("EGRESS_PROXY_LISTEN", map[bool]string{true: "off", false: ":3128"}[standalone]); listen != "off" {
		startEgressProxy(listen, allow)
	}
	runClient(dataplaneURL, token, allow, store)
}

// warnInsecureURL logs a hard warning when a control-plane URL uses a plaintext
// scheme (http/ws), over which the enrollment code and connector token would
// travel unencrypted. Non-fatal so local/test setups still work.
func warnInsecureURL(name, raw string) {
	if strings.HasPrefix(raw, "http://") || strings.HasPrefix(raw, "ws://") {
		logWarn("%s uses a plaintext scheme (%s) — the enrollment code and connector token travel unencrypted; use https:// / wss:// in production", name, raw)
	}
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func readToken(f string) string {
	b, err := os.ReadFile(f)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}
