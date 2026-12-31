package main

import (
	"path"
	"regexp"
	"strings"
)

// CommandPolicy is a resource's command list as the data plane enforces it: an ALLOW list
// (only what it names may run) or a DENY list (everything may run except what it names).
// The console compiles it from the resource's command list and sends it with the target.
//
// What it is and is not. Where the command arrives whole and structured (an SSH exec
// request, a Kubernetes exec argv, a Redis or MongoDB command) the match is exact and
// is a real control for an ALLOW list. A DENY list is a guardrail there too: it catches the
// commands it names, but a shell has other ways to write or reach them. On an interactive shell the data plane only sees what was typed, and
// the shell expands it afterwards (aliases, history, completion, variables, scripts), so
// there the list is a guardrail that catches the typed line, not a boundary: say so
// wherever it is offered.
type CommandPolicy struct {
	Mode    string   `json:"mode"` // "allow" | "deny"
	Entries []string `json:"entries"`
	Name    string   `json:"name,omitempty"`
}

// Active reports whether the policy restricts anything.
func (p *CommandPolicy) Active() bool {
	return p != nil && (p.Mode == "deny" && len(p.Entries) > 0 || p.Mode == "allow")
}

// A line is cut into the commands it is made of at every separator a shell would run
// as a separate command, and command substitutions are opened up so what is inside is
// looked at too.
var (
	cmdSeparators   = regexp.MustCompile(`\|\||&&|[;|&\n\r]`)
	cmdSubstitution = regexp.MustCompile("\\$\\(|`|<\\(|>\\(")
	cmdWordSplit    = regexp.MustCompile(`[\s;|&()<>` + "`" + `'"{}]+`)
)

// Check returns whether a typed or sent command line may run, and why not.
func (p *CommandPolicy) Check(line string) (bool, string) {
	if !p.Active() {
		return true, ""
	}
	line = strings.TrimSpace(line)
	if line == "" {
		return true, ""
	}
	if p.Mode == "allow" {
		return p.checkAllow(line)
	}
	return p.checkDeny(line)
}

// ALLOW: every command in the line must be listed. A line that hides one from view
// (command substitution, process substitution) cannot be checked, so it is refused; so is
// one that does more than run listed commands: a file redirection, or a variable set for
// the command, which can change what it runs.
func (p *CommandPolicy) checkAllow(line string) (bool, string) {
	if cmdSubstitution.MatchString(line) {
		return false, "a command substitution cannot be checked against the allow list"
	}
	line, redirects, ok := dropPlainRedirects(line)
	if !ok {
		return false, "a quote is not closed"
	}
	for _, seg := range cmdSeparators.Split(line, -1) {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		name, why := allowedCommand(seg)
		if p.listed(seg, name, redirects) {
			continue
		}
		switch {
		case redirects:
			why = "a file redirection is not allowed while an allow list is active"
		case why == "":
			why = "the command is not on the allow list"
		}
		return false, why
	}
	return true, ""
}

// plainRedirect is a redirection that touches no file: to or from /dev/null, or one
// output into another (2>&1).
var plainRedirect = regexp.MustCompile(`^(?:[0-9]?>>?\s*/dev/null|&>>?\s*/dev/null|[0-9]?<\s*/dev/null|[0-9]?>&[0-9])(?:[\s;|&]|$)`)

// dropPlainRedirects takes those out of a line and reports whether another redirection is
// left outside quotes. ok is false when a quote is left open.
func dropPlainRedirects(line string) (rest string, redirects, ok bool) {
	var b strings.Builder
	var quote byte
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case quote != 0:
			if c == quote {
				quote = 0
			} else if c == '\\' && quote == '"' && i+1 < len(line) {
				b.WriteByte(c)
				i++
				c = line[i]
			}
		case c == '\'' || c == '"':
			quote = c
		case c == '\\' && i+1 < len(line):
			b.WriteByte(c)
			i++
			c = line[i]
		case c == '<' || c == '>' || c == '&' || c >= '0' && c <= '9' && (i == 0 || strings.IndexByte(" \t;|&", line[i-1]) >= 0):
			if m := plainRedirect.FindString(line[i:]); m != "" {
				i += len(strings.TrimRight(m, " \t\r\n;|&")) - 1
				b.WriteByte(' ')
				continue
			}
			redirects = redirects || c == '<' || c == '>'
		}
		b.WriteByte(c)
	}
	return b.String(), redirects, quote == 0
}

// DENY: nothing in the line may be listed. Every word is looked at, not only the first,
// so wrappers (sudo rm, bash -c 'rm ...', xargs rm, env rm) and substitutions do not hide a
// listed command. That also refuses a line that merely mentions one (echo rm); a deny list
// errs on the side of refusing.
func (p *CommandPolicy) checkDeny(line string) (bool, string) {
	for _, seg := range cmdSeparators.Split(line, -1) {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		for _, e := range p.Entries {
			if entryIsPattern(e) && globMatch(normalize(e), normalize(seg)) {
				return false, "matches the deny list (" + e + ")"
			}
		}
	}
	for _, w := range cmdWordSplit.Split(line, -1) {
		if w == "" {
			continue
		}
		base := baseName(w)
		for _, e := range p.Entries {
			if !entryIsPattern(e) && strings.EqualFold(strings.TrimSpace(e), base) {
				return false, base + " is on the deny list"
			}
		}
	}
	return true, ""
}

// listed reports whether one command (no separators in it) matches an entry. An entry of
// one plain word names a command whatever its arguments (name is allowedCommand's answer,
// "" for none); anything with a space or a * is matched, glob style, against the whole
// command with whitespace collapsed. A redirection has to be written in the entry.
func (p *CommandPolicy) listed(cmd, name string, redirects bool) bool {
	n := normalize(cmd)
	for _, e := range p.Entries {
		if redirects && !strings.ContainsAny(e, "<>") {
			continue
		}
		if !entryIsPattern(e) {
			if !redirects && namesCommand(e, name) {
				return true
			}
			continue
		}
		if globMatch(normalize(e), n) {
			return true
		}
	}
	return false
}

// systemDir is where a path to a command still means the command of that name; in any
// other directory it is a different file, which an entry has to name by its path.
var systemDir = regexp.MustCompile(`^/(?:usr/(?:local/)?)?s?bin/([^/]+)$`)

// namesCommand reports whether a one-word entry names the command word as it is run.
func namesCommand(entry, word string) bool {
	entry = strings.TrimSpace(entry)
	if word == "" {
		return false
	}
	if m := systemDir.FindStringSubmatch(word); m != nil && strings.EqualFold(entry, m[1]) {
		return true
	}
	return strings.EqualFold(entry, word)
}

var (
	plainWord = regexp.MustCompile(`^[\w./+@%:\[-][\w./+@%:\]-]*$`)
	userName  = regexp.MustCompile(`^[A-Za-z_][\w.-]*$`)
)

// allowedCommand is the command word of one command for an allow list, looking through the
// wrappers that only run another command. Only what is understood for certain is looked
// through: a wrapper's option that is not known here, a variable set for the command or a
// command word the shell would still change gives "" and why.
func allowedCommand(cmd string) (name, why string) {
	words := strings.Fields(cmd)
	for i := 0; i < len(words); i++ {
		w := strings.TrimPrefix(words[i], `\`)
		if n := len(w); n > 2 && (w[0] == '\'' || w[0] == '"') && w[n-1] == w[0] {
			w = w[1 : n-1]
		}
		if strings.Contains(w, "=") {
			return "", "a variable set for a command is not allowed while an allow list is active"
		}
		if !plainWord.MatchString(w) {
			return "", "the command cannot be checked against the allow list"
		}
		wrapper := w
		if m := systemDir.FindStringSubmatch(w); m != nil {
			wrapper = m[1]
		}
		var flags, userFlags string
		switch wrapper {
		case "sudo", "doas":
			flags, userFlags = " -n -k -S -H ", " -u -g "
		case "time":
			flags = " -p "
		case "env", "nice", "nohup", "command", "exec":
		default:
			return w, ""
		}
		j := i + 1
		for ; j < len(words) && strings.HasPrefix(words[j], "-"); j++ {
			switch {
			case words[j] == "--":
			case strings.Contains(flags, " "+words[j]+" "):
			case strings.Contains(userFlags, " "+words[j]+" ") && j+1 < len(words) && userName.MatchString(words[j+1]):
				j++
			default:
				return "", "an option of " + wrapper + " cannot be checked against the allow list"
			}
		}
		if j == len(words) {
			return w, "" // the wrapper alone
		}
		i = j - 1
	}
	return "", "the command cannot be checked against the allow list"
}

func entryIsPattern(e string) bool {
	e = strings.TrimSpace(e)
	return strings.ContainsAny(e, " *?\t")
}

func normalize(s string) string { return strings.Join(strings.Fields(s), " ") }

// globMatch matches s against a pattern where * is any run of characters (including none).
func globMatch(pattern, s string) bool {
	pattern = strings.ToLower(pattern)
	s = strings.ToLower(s)
	// "systemctl status *" also names "systemctl status" with nothing after it.
	if strings.HasSuffix(pattern, " *") && globMatch(strings.TrimSuffix(pattern, " *"), s) {
		return true
	}
	ok, err := path.Match(strings.ReplaceAll(pattern, "/", "\x00"), strings.ReplaceAll(s, "/", "\x00"))
	if err == nil && ok {
		return true
	}
	// path.Match's * stops at "/", mapped away above, so only the plain star case is left to
	// check the long way for patterns path.Match rejects (a bad bracket).
	return err != nil && simpleGlob(pattern, s)
}

func simpleGlob(p, s string) bool {
	parts := strings.Split(p, "*")
	if len(parts) == 1 {
		return p == s
	}
	if !strings.HasPrefix(s, parts[0]) {
		return false
	}
	s = s[len(parts[0]):]
	for i := 1; i < len(parts)-1; i++ {
		j := strings.Index(s, parts[i])
		if j < 0 {
			return false
		}
		s = s[j+len(parts[i]):]
	}
	return strings.HasSuffix(s, parts[len(parts)-1])
}

func baseName(w string) string {
	w = strings.Trim(w, `'"\`)
	if i := strings.LastIndex(w, "/"); i >= 0 {
		w = w[i+1:]
	}
	return strings.TrimSpace(w)
}

// CheckArgv is Check for a command that arrives already split: a Kubernetes exec argv, a
// Redis or MongoDB command. There is no shell to expand anything, so the words are matched
// as they are: the first word against name entries (case-insensitively), the joined words
// against pattern entries. Nothing is cut at ; | & because they are data here, not syntax.
func (p *CommandPolicy) CheckArgv(argv []string) (bool, string) {
	if !p.Active() || len(argv) == 0 {
		return true, ""
	}
	line := normalize(strings.Join(argv, " "))
	name := baseName(argv[0])
	names := func(e string) bool { return strings.EqualFold(strings.TrimSpace(e), name) }
	if p.Mode == "allow" {
		names = func(e string) bool { return namesCommand(e, argv[0]) }
	}
	listed := false
	for _, e := range p.Entries {
		if entryIsPattern(e) {
			if globMatch(normalize(e), line) {
				listed = true
				break
			}
			continue
		}
		if names(e) {
			listed = true
			break
		}
	}
	if p.Mode == "allow" {
		if !listed {
			return false, argv[0] + " is not on the allow list"
		}
		return true, ""
	}
	if listed {
		return false, name + " is on the deny list"
	}
	return true, ""
}

var shellNames = map[string]bool{"sh": true, "bash": true, "dash": true, "zsh": true, "ash": true, "ksh": true}

// CheckExec is the check for a command run in a container (kubectl exec -- argv...). The argv
// is exact, so the first word is matched as it is; but the usual way round a list is a
// wrapper (sh -c '...', env rm, xargs rm), so a deny list also looks at every word, and a
// shell's -c script is checked as the shell line it is.
func (p *CommandPolicy) CheckExec(argv []string) (bool, string) {
	if !p.Active() || len(argv) == 0 {
		return true, ""
	}
	if ok, why := p.CheckArgv(argv); !ok {
		return false, why
	}
	if p.Mode == "deny" {
		if ok, why := p.Check(strings.Join(argv, " ")); !ok {
			return false, why
		}
	}
	if shellNames[baseName(argv[0])] {
		for i := 1; i < len(argv)-1; i++ {
			if strings.HasPrefix(argv[i], "-") && strings.Contains(argv[i], "c") {
				return p.Check(argv[i+1])
			}
		}
	}
	return true, ""
}
