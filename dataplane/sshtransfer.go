package main

import (
	"regexp"
	"strings"
)

// Which exec requests of a recorded SSH session are a file transfer.
//
// A transfer's bytes are not in the recording, only its command, its files and
// what it says on stderr. So a command counts as one only when it is nothing
// else: the server's shell reads the whole line, and "scp -f x; bash" or
// "id >&2; exec sftp-server" would run unseen behind a transfer's name. A line
// that starts a transfer and does not stand alone is refused, because running
// it as an ordinary command would lead round the resource's file rule.

type transferKind int

const (
	notTransfer transferKind = iota
	sftpTransferCmd
	copyTransferCmd // scp, rsync
	mixedTransferCmd
)

// What looks like a transfer at all.
var (
	scpUpload   = regexp.MustCompile(`^\s*(?:\S*/)?scp\b.*\s-[a-zA-Z0-9]*t\b`)
	scpDownload = regexp.MustCompile(`^\s*(?:\S*/)?scp\b.*\s-[a-zA-Z0-9]*f\b`)
	// PuTTY and WinSCP look for the program themselves when the subsystem is missing: "test -x ... && exec /usr/lib/sftp-server".
	sftpFallback = regexp.MustCompile(`\bexec\s+(?:\S*/)?sftp-server\s*$`)
	sftpServer   = regexp.MustCompile(`^\s*(?:(?:exec|command|env|sudo|doas)\s+(?:-\S+\s+(?:\w+\s+)?)*)*(?:\S*/)?(?:sftp-server|internal-sftp)(?:\s|$)`)
	rsyncServer  = regexp.MustCompile(`^\s*(?:\S*/)?rsync\s+--server\b`)
)

var (
	// Where a system keeps its own programs. One of the same name in a home
	// folder may be anything the user put there.
	programDir = regexp.MustCompile(`^/(?:usr/(?:local/)?|opt/(?:[\w.+-]+/)+|nix/store/[\w.+-]+/|run/current-system/sw/)?(?:lib|lib32|lib64|libexec|s?bin)/(?:[\w.+-]+/)*$`)
	scpFlags   = regexp.MustCompile(`^-[vrpdqBCTEO12346tf]+$`)
	puttyLine  = regexp.MustCompile(`^\s*test -x ([\w./+-]+) && exec ([\w./+-]+)\s*$`)
)

func systemProgram(path string, names ...string) bool {
	dir, base := "", path
	if i := strings.LastIndexByte(path, '/'); i >= 0 {
		dir, base = path[:i+1], path[i+1:]
	}
	if dir != "" && (strings.Contains(dir, "/../") || !programDir.MatchString(dir)) {
		return false
	}
	for _, n := range names {
		if base == n {
			return true
		}
	}
	return false
}

// classifyTransfer says what kind of transfer a command is, and for scp and
// rsync whether files go to the server.
func classifyTransfer(command string) (kind transferKind, upload bool) {
	sftp := sftpServer.MatchString(command) || sftpFallback.MatchString(command)
	scp := scpUpload.MatchString(command) || scpDownload.MatchString(command)
	rsync := rsyncServer.MatchString(command)
	if !sftp && !scp && !rsync {
		return notTransfer, false
	}
	if sftp && puttyFallback(command) {
		return sftpTransferCmd, false
	}
	words, ok := plainWords(command)
	if !ok {
		return mixedTransferCmd, false
	}
	switch {
	case sftp && onlySftp(words):
		return sftpTransferCmd, false
	case scp:
		if upload, ok := onlyScp(words); ok {
			return copyTransferCmd, upload
		}
	case rsync:
		if upload, ok := onlyRsync(words); ok {
			return copyTransferCmd, upload
		}
	}
	return mixedTransferCmd, false
}

// puttyFallback: lines of "test -x P && exec P", then "exec sftp-server".
func puttyFallback(command string) bool {
	lines := strings.Split(strings.TrimSpace(command), "\n")
	for _, l := range lines[:len(lines)-1] {
		m := puttyLine.FindStringSubmatch(l)
		if m == nil || m[1] != m[2] || !systemProgram(m[1], "sftp-server") {
			return false
		}
	}
	last := lines[len(lines)-1]
	if m := puttyLine.FindStringSubmatch(last); m != nil {
		return m[1] == m[2] && systemProgram(m[1], "sftp-server")
	}
	words, ok := plainWords(last)
	return ok && onlySftp(words)
}

func onlySftp(w []string) bool {
	if len(w) > 0 && (w[0] == "exec" || w[0] == "command") {
		w = w[1:]
	}
	if len(w) > 0 && systemProgram(w[0], "sudo", "doas") {
		for w = w[1:]; len(w) > 0; {
			if t := w[0]; t == "-n" || t == "-E" || t == "-H" || t == "--" {
				w = w[1:]
			} else if t == "-u" && len(w) > 1 {
				w = w[2:]
			} else {
				break
			}
		}
	}
	return len(w) > 0 && systemProgram(w[0], "sftp-server", "internal-sftp")
}

// onlyScp: scp's server side, "scp [-v -r -p -d] -t|-f [--] path...". It takes
// one direction; with both, the two sides would not agree on which.
func onlyScp(w []string) (upload, ok bool) {
	if !systemProgram(w[0], "scp") {
		return false, false
	}
	to, from, operands := false, false, false
	for _, a := range w[1:] {
		switch {
		case operands:
		case a == "--":
			operands = true
		case strings.HasPrefix(a, "-"):
			if !scpFlags.MatchString(a) {
				return false, false
			}
			to = to || strings.Contains(a, "t")
			from = from || strings.Contains(a, "f")
		}
	}
	return to, to != from
}

// onlyRsync: rsync's server side. rsync itself always puts --sender second, so
// one anywhere else is an attempt to be taken for the other direction. As a
// daemon it can run programs its configuration names.
func onlyRsync(w []string) (upload, ok bool) {
	if len(w) < 2 || !systemProgram(w[0], "rsync") || w[1] != "--server" {
		return false, false
	}
	rest, sender := w[2:], false
	if len(rest) > 0 && rest[0] == "--sender" {
		rest, sender = rest[1:], true
	}
	for _, a := range rest {
		for _, bad := range []string{"--sender", "--no-sender", "--daemon", "--config", "--dparam"} {
			if a == bad || strings.HasPrefix(a, bad+"=") {
				return false, false
			}
		}
	}
	return !sender, true
}

// plainWords splits one simple command the way a shell does. ok is false for
// anything that could be more than that: a second command, a redirection, a
// substitution, a variable, a brace list, an open quote, an option made by a
// file name pattern.
func plainWords(s string) (words []string, ok bool) {
	var cur strings.Builder
	in, pattern := false, false
	done := func() bool {
		if in {
			t := cur.String()
			// The first word names the program; an option must read as it is.
			if pattern && (len(words) == 0 || strings.HasPrefix(t, "-")) {
				return false
			}
			words = append(words, t)
		}
		cur.Reset()
		in, pattern = false, false
		return true
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == ' ' || c == '\t':
			if !done() {
				return nil, false
			}
		case c == '\'':
			j := strings.IndexByte(s[i+1:], '\'')
			if j < 0 {
				return nil, false
			}
			cur.WriteString(s[i+1 : i+1+j])
			in, i = true, i+1+j
		case c == '"':
			in = true
			for i++; i < len(s) && s[i] != '"'; i++ {
				if s[i] == '$' || s[i] == '`' {
					return nil, false
				}
				if s[i] == '\\' && i+1 < len(s) && strings.IndexByte("$`\"\\", s[i+1]) >= 0 {
					i++
				}
				cur.WriteByte(s[i])
			}
			if i >= len(s) {
				return nil, false
			}
		case c == '\\':
			if i+1 >= len(s) || s[i+1] == '\n' {
				return nil, false
			}
			i++
			in = true
			cur.WriteByte(s[i])
		case strings.IndexByte(";&|<>()`$\n\r{}\x00", c) >= 0:
			return nil, false
		case c == '#' && !in:
			return nil, false
		default:
			if c == '*' || c == '?' || c == '[' {
				pattern = true
			}
			in = true
			cur.WriteByte(c)
		}
	}
	if !done() || len(words) == 0 {
		return nil, false
	}
	return words, true
}
