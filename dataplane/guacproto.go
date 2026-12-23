package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

// readRawInstruction reads one complete Guacamole instruction from br and returns
// its exact raw bytes (length prefixes, values, separators, terminating ';'). Used
// to relay guacd -> browser one whole instruction per WebSocket message, so a large
// instruction (e.g. an initial full-frame image) is never split across frames.
func readRawInstruction(br *bufio.Reader) ([]byte, error) {
	var raw []byte
	for {
		lenStr, err := br.ReadString('.')
		if err != nil {
			return nil, err
		}
		raw = append(raw, lenStr...)
		n, err := strconv.Atoi(strings.TrimSuffix(lenStr, "."))
		if err != nil || n < 0 {
			return nil, fmt.Errorf("bad length %q", lenStr)
		}
		for i := 0; i < n; i++ {
			ch, _, err := br.ReadRune()
			if err != nil {
				return nil, err
			}
			var b [4]byte
			raw = append(raw, b[:utf8.EncodeRune(b[:], ch)]...)
		}
		sep, _, err := br.ReadRune()
		if err != nil {
			return nil, err
		}
		raw = append(raw, byte(sep))
		if sep == ';' {
			return raw, nil
		}
		if sep != ',' {
			return nil, fmt.Errorf("bad separator %q", sep)
		}
	}
}

// encodeInstruction builds a Guacamole instruction: LENGTH.VALUE,…; where LENGTH
// is the rune count of VALUE (e.g. "6.select,3.rdp;").
func encodeInstruction(elems ...string) []byte {
	var b strings.Builder
	for i, e := range elems {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, "%d.%s", len([]rune(e)), e)
	}
	b.WriteByte(';')
	return []byte(b.String())
}

// parseInstruction reads one instruction from r. The first element is the opcode,
// the rest are its arguments.
func parseInstruction(r *bufio.Reader) (string, []string, error) {
	var elems []string
	for {
		lenStr, err := r.ReadString('.')
		if err != nil {
			return "", nil, err
		}
		n, err := strconv.Atoi(strings.TrimSuffix(lenStr, "."))
		if err != nil || n < 0 {
			return "", nil, fmt.Errorf("bad length %q", lenStr)
		}
		// The length is the sender's claim: memory grows with what arrives, never
		// with the number (a huge one would panic and take the process down).
		var val strings.Builder
		for i := 0; i < n; i++ {
			ch, _, err := r.ReadRune()
			if err != nil {
				return "", nil, err
			}
			val.WriteRune(ch)
		}
		sep, _, err := r.ReadRune()
		if err != nil {
			return "", nil, err
		}
		elems = append(elems, val.String())
		if sep == ';' {
			break
		}
		if sep != ',' {
			return "", nil, fmt.Errorf("bad separator %q", sep)
		}
	}
	if len(elems) == 0 {
		return "", nil, fmt.Errorf("empty instruction")
	}
	return elems[0], elems[1:], nil
}

// GuacConn is the resolved connection descriptor injected into the guacd handshake.
type GuacConn struct {
	Protocol, Hostname, Port, Username, Secret, SecretKind string
	// SealedSecret is the secret sealed to the connector's vault key; when set,
	// Secret is a placeholder the connector replaces (connector/vault.go).
	SealedSecret string
	// Administrator rights for the session, and the pinned SSH host key for a Linux server.
	Elevate            *elevateTarget
	SSHHostKey         string
	// The resource's command list for a browser SSH session (guacgate.go); nil: none.
	Commands           *CommandPolicy
	Width, Height, Dpi int
	Params             map[string]string // resolved guacd arg-name→value (server-layout, color-depth, enable-*, disable-copy/paste)
}

// injectDrivePath gives an RDP drive session-scoped isolation: a fresh
// /drive/<sessionID> that create-drive-path makes on connect. No-op unless the
// drive is enabled.
func injectDrivePath(params map[string]string, sessionID string) {
	if params != nil && params["enable-drive"] == "true" {
		params["drive-path"] = "/drive/" + sessionID
	}
}

// buildConnect echoes one value per arg name guacd listed, filling connection
// params from c. The leading VERSION arg is echoed back (spike-confirmed);
// names it doesn't recognise get an empty value (guacd default).
func buildConnect(argNames []string, c GuacConn) []byte {
	elems := []string{"connect"}
	for _, name := range argNames {
		switch {
		case strings.HasPrefix(name, "VERSION"):
			elems = append(elems, name)
		case name == "hostname":
			elems = append(elems, c.Hostname)
		case name == "port":
			elems = append(elems, c.Port)
		case name == "username":
			elems = append(elems, c.Username)
		case name == "password":
			if c.SecretKind == "PASSWORD" {
				elems = append(elems, c.Secret)
			} else {
				elems = append(elems, "")
			}
		case name == "private-key":
			if c.SecretKind == "KEY" {
				elems = append(elems, c.Secret)
			} else {
				elems = append(elems, "")
			}
		case name == "ignore-cert":
			elems = append(elems, "true") // RDP: accept the target's self-signed cert
		case name == "security":
			// Per-resource override (via guacParams) wins; default to negotiate.
			if v, ok := c.Params["security"]; ok && v != "" {
				elems = append(elems, v)
			} else {
				elems = append(elems, "any") // default: let guacd negotiate (NLA/TLS/RDP)
			}
		case name == "resize-method":
			elems = append(elems, "display-update") // smoother RDP resize when supported
		default:
			if v, ok := c.Params[name]; ok {
				elems = append(elems, v)
			} else {
				elems = append(elems, "")
			}
		}
	}
	return encodeInstruction(elems...)
}

// guacInst is one instruction of a browser message; raw is its exact bytes.
type guacInst struct {
	op   string
	args []string
	raw  []byte
}

var errGuacMessage = errors.New("malformed Guacamole message")

// splitInstructions reads a browser message into its instructions. A client may
// send several in one message, and every rule about what may reach guacd is
// about single instructions, so this is where a message is taken apart.
//
// It accepts only what this code and guacd read the same way: whole instructions
// with plain decimal lengths (counted in characters), valid UTF-8, no NUL (guacd
// would end the string there), and key events written as guacamole-common-js
// writes them. Anything else is an error, and none of the message may be used.
func splitInstructions(msg []byte) ([]guacInst, error) {
	if !utf8.Valid(msg) || bytes.IndexByte(msg, 0) >= 0 {
		return nil, errGuacMessage
	}
	var out []guacInst
	for len(msg) > 0 {
		var elems []string
		rest := msg
		for {
			dot := bytes.IndexByte(rest, '.')
			if dot <= 0 || dot > 9 {
				return nil, errGuacMessage
			}
			n, ok := plainInt(string(rest[:dot]))
			if !ok {
				return nil, errGuacMessage
			}
			rest = rest[dot+1:]
			end := 0
			for ; n > 0 && end < len(rest); n-- {
				_, size := utf8.DecodeRune(rest[end:])
				end += size
			}
			if n > 0 || end == len(rest) {
				return nil, errGuacMessage
			}
			elems = append(elems, string(rest[:end]))
			sep := rest[end]
			rest = rest[end+1:]
			if sep == ';' {
				break
			}
			if sep != ',' {
				return nil, errGuacMessage
			}
		}
		in := guacInst{op: elems[0], args: elems[1:], raw: msg[:len(msg)-len(rest)]}
		if in.op == "key" && !validKey(in.args) {
			return nil, errGuacMessage
		}
		out = append(out, in)
		msg = rest
	}
	return out, nil
}

// plainInt reads digits only, up to nine of them: no sign, space or overflow
// that another reader might take differently.
func plainInt(s string) (int, bool) {
	if s == "" || len(s) > 9 || strings.Trim(s, "0123456789") != "" {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	return n, err == nil
}

// validKey: key,<keysym>,<0|1>.
func validKey(args []string) bool {
	if len(args) != 2 || (args[1] != "0" && args[1] != "1") {
		return false
	}
	_, ok := plainInt(args[0])
	return ok
}

// forwardable is what of a browser message may go on: the instructions keep
// accepts, or nothing at all when the message cannot be read.
func forwardable(msg []byte, keep func(op string) bool) []byte {
	insts, err := splitInstructions(msg)
	if err != nil {
		return nil
	}
	var out []byte
	for _, in := range insts {
		if keep(in.op) {
			out = append(out, in.raw...)
		}
	}
	return out
}

// vendorMessage is what of a message from the session's user reaches guacd.
func vendorMessage(msg []byte, inputAllowed bool) []byte {
	return forwardable(msg, func(op string) bool { return vendorMayForward(op, inputAllowed) })
}

// viewerMessage is what of a message from a viewer reaches guacd.
func viewerMessage(msg []byte, hasControl bool) []byte {
	return forwardable(msg, func(op string) bool { return viewerMayForward(op, hasControl) })
}

// viewerUpstreamAlways are the instructions a WATCHING viewer must still be able to
// send even though it holds no control.
//
// guacd polls every connected user and disconnects one that sends nothing for
// GUACD_USEC_TIMEOUT (15 s by default). An idle read-only viewer's only traffic is
// its echo of guacd's own `sync`, so gating the whole upstream direction made a
// monitoring admin's view die seconds after it opened, reported to them as "The
// session ended or is no longer available." while the session was in fact live.
//
// Only protocol liveness is exempt. Everything else a browser sends -- key, mouse,
// size, clipboard, file transfer -- is either input or would mutate the session the
// vendor is sharing, and stays gated on actually holding control.
var viewerUpstreamAlways = map[string]bool{"sync": true, "nop": true}

// vendorInput are the user's own instructions held back while someone else
// holds control, or a moderated session's moderator isn't watching: what they
// type, point, paste or send as files. The rest still passes, so their
// connection stays alive (sync, nop) and keeps its size; gating every
// instruction made guacd drop the user at once.
var vendorInput = map[string]bool{"key": true, "mouse": true, "touch": true, "clipboard": true, "file": true, "pipe": true, "blob": true, "end": true, "put": true, "argv": true}

// vendorMayForward decides whether one instruction from the session's user reaches guacd.
func vendorMayForward(op string, inputAllowed bool) bool {
	return inputAllowed || !vendorInput[op]
}

// viewerMayForward decides whether one instruction from a viewer reaches guacd.
func viewerMayForward(op string, hasControl bool) bool {
	return viewerUpstreamAlways[op] || hasControl
}

// guacCredentialUnavailable is the status the connector sends when the
// customer's vault did not hand out the password (connector/vault.go); the
// browser words it (src/lib/gateway/connect-error.ts).
const guacCredentialUnavailable = "3841"

// connectRefusal: the instruction that came instead of "ready" is an error
// with a message and a status, and the audit reason for it.
func connectRefusal(op string, args []string, err error) (string, bool) {
	if err != nil || op != "error" || len(args) < 2 {
		return "", false
	}
	if args[1] == guacCredentialUnavailable {
		return "vault_credential_unavailable", true
	}
	return "guac_connect_error", true
}
