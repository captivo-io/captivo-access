package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/jfjallid/go-smb/dcerpc"
	"github.com/jfjallid/go-smb/dcerpc/mslsad"
	"github.com/jfjallid/go-smb/dcerpc/msscmr"
	"github.com/jfjallid/go-smb/dcerpc/smbtransport"
	"github.com/jfjallid/go-smb/smb"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// Where a Windows server keeps passwords of its own (rotate op "usage"):
// services, scheduled tasks and IIS that sign in as a user account hold a copy
// of its password, and stop working when that password changes elsewhere. This
// lists them, as the resource's administrator account, over the same SMB
// connection account discovery uses. It only reads, and only names leave: not
// a command line, not a file's content, never a password (IIS keeps them,
// encrypted or not, in the file read here).
//
// What needs no saved password is left out, because a rotation does not touch
// it: LocalSystem and the like, managed service accounts (NAME$), a task that
// runs only while its user is signed in.

const (
	usageMax = 400
	// Inside rotateTimeout: a slow server gives a partial answer, not none.
	usageRead        = 16 * time.Second // reading
	usageAll         = 21 * time.Second // and working out whose accounts those are
	usageWorkers     = 8                // requests under way at once on the connection
	usageTasksMax    = 3000
	usageFileMax     = 8 << 20
	usageTaskFileMax = 512 << 10

	usageTasksDir = `System32\Tasks`
	usageIISDir   = `System32\inetsrv\config\`

	ntNameNotFound uint32 = 0xc0000034
	ntPathNotFound uint32 = 0xc000003a

	ntPipeNotAvailable uint32 = 0xc00000ac
)

// A service whose status has this type bit is one user's copy of a per-user
// service: it runs with that user's own sign-in.
const serviceUserType = 0x40

func accountUsage(ctx context.Context, k *ecdh.PrivateKey, allow *TargetMatcher, req tunnel.RotateRequest) tunnel.RotateResponse {
	if k == nil {
		return tunnel.RotateResponse{Error: "no vault key"}
	}
	if req.Method != "windows" {
		return tunnel.RotateResponse{Error: "this can be read on a Windows server only"}
	}
	r := req.Reconcile
	if r == nil {
		return tunnel.RotateResponse{Error: "reading this needs the administrator account"}
	}
	if r.Host != req.Host || r.Port != req.Port {
		return tunnel.RotateResponse{Error: "the administrator account is for another host"}
	}
	if r.SecretKey {
		return tunnel.RotateResponse{Error: "a Windows administrator account signs in with a password"}
	}
	secret, err := openSealed(k, r.Sealed, vaultReconcileAAD(r.Host, r.Port, r.Username))
	if err != nil {
		return tunnel.RotateResponse{Error: "the administrator account does not open here"}
	}
	if !egressAllowed(allow, windowsAddr(req.Host)) {
		denied()
		logDenied("usage", windowsAddr(req.Host))
		return tunnel.RotateResponse{Error: "the server's file-sharing port is not allowed by this connector"}
	}
	return windowsUsage(ctx, &windowsTarget{host: req.Host, port: windowsSMBPort, reconcile: &reconcileSecret{username: r.Username, secret: secret}}, req.Username, req.Domain)
}

// foundUse is a use before its account is known by SID. account is what the
// server's configuration says: a name in one of several forms, or a SID.
type foundUse struct {
	kind, name, label, state, account string
}

func windowsUsage(ctx context.Context, t *windowsTarget, username, domain string) tunnel.RotateResponse {
	all, cancelAll := context.WithTimeout(ctx, usageAll)
	defer cancelAll()
	ctx, cancel := context.WithTimeout(all, usageRead)
	defer cancel()
	adminDomain, admin := windowsCredential(t.reconcile.username)
	c, err := t.connect(ctx, adminDomain, admin, t.reconcile.secret)
	if err != nil {
		return tunnel.RotateResponse{Error: "the administrator account could not sign in: " + windowsSignInResult(err).detail}
	}
	defer c.Close()
	// The library's calls take no context: when time is up, closing the
	// connection ends the one that hangs.
	stop := context.AfterFunc(all, c.Close)
	defer stop()

	var uses []foundUse
	var unread []string
	refused := 0
	for _, part := range []struct {
		what string
		read func(context.Context, *smb.Connection) ([]foundUse, string, error)
	}{{"services", usageServices}, {"IIS", usageIIS}, {"scheduled tasks", usageTasks}} {
		if ctx.Err() != nil {
			unread = append(unread, part.what+": the server answered too slowly")
			continue
		}
		u, note, err := part.read(ctx, c)
		uses = append(uses, u...)
		switch {
		case ctx.Err() != nil:
			unread = append(unread, part.what+": not all of them; the server answered too slowly")
		case err != nil:
			if accessDenied(err) {
				refused++
			}
			unread = append(unread, part.what+": "+usageError(err))
		case note != "":
			unread = append(unread, part.what+": "+note)
		}
	}
	if refused == 3 {
		return tunnel.RotateResponse{Error: "the administrator account has no administrator right over the network: use the built-in Administrator or a domain account in the server's Administrators group"}
	}
	if len(uses) == 0 && len(unread) == 3 {
		return tunnel.RotateResponse{Error: "the server let nothing be read: " + strings.Join(unread, "; ")}
	}

	host := ""
	if ti := c.GetTargetInfo(); ti != nil {
		host = ti.NBComputerName
	}
	n := newWinNames(c, host)
	out := joinUses(uses, n, usageTarget(username, domain))
	if len(out) > usageMax {
		unread = append(unread, fmt.Sprintf("more than %d uses were found; the rest are not listed", usageMax))
		out = out[:usageMax]
	}
	return tunnel.RotateResponse{Outcome: "ok", Uses: out, Unread: unread}
}

// usageTarget is the resource's account as a name to look up: with the
// resource's domain when the user name carries none.
func usageTarget(username, domain string) string {
	u, d := strings.TrimSpace(username), strings.TrimSpace(domain)
	if d != "" && !strings.ContainsAny(u, `\@`) {
		return d + `\` + u
	}
	if !strings.ContainsAny(u, `\@`) {
		return `.\` + u
	}
	return u
}

// accountNames resolves account names and SIDs, as the server itself does.
type accountNames interface {
	// sid of a name; "" when the server does not know it.
	sid(name string) string
	// display is DOMAIN\name for a SID; the SID itself when it is unknown.
	display(sid string) string
	// full writes ".\name" as COMPUTER\name.
	full(name string) string
}

// joinUses turns what was read into the answer: one row per use of a user
// account that needs its password, the resource's own first.
func joinUses(uses []foundUse, n accountNames, target string) []tunnel.AccountUse {
	mySID, myName := n.sid(target), n.full(target)
	out := []tunnel.AccountUse{}
	for _, u := range uses {
		sid, shown := u.account, ""
		if !isSID(sid) {
			if systemAccountName(u.account) {
				continue
			}
			sid = n.sid(u.account)
			shown = n.full(u.account)
		}
		if sid != "" {
			if !userSID(sid) {
				continue
			}
			shown = n.display(sid)
		}
		if strings.HasSuffix(shown, "$") { // a managed service account: Windows changes its password itself
			continue
		}
		mine := sid != "" && sid == mySID || (sid == "" || mySID == "") && strings.EqualFold(shown, myName)
		out = append(out, tunnel.AccountUse{Kind: u.kind, Name: usageText(u.name, 260), Label: usageText(u.label, 260), State: u.state, Account: usageText(shown, 260), Mine: mine})
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Mine != b.Mine {
			return a.Mine
		}
		if x, y := strings.ToLower(a.Account), strings.ToLower(b.Account); x != y {
			return x < y
		}
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		return strings.ToLower(a.Name) < strings.ToLower(b.Name)
	})
	return out
}

func usageText(s string, n int) string {
	r := []rune(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, s))
	if len(r) > n {
		r = r[:n]
	}
	return string(r)
}

func isSID(s string) bool { return len(s) > 4 && strings.EqualFold(s[:4], "S-1-") }

// userSID: an account of a computer or a domain, or of Entra ID; not a
// built-in identity (LocalSystem, a service's or an application pool's own).
func userSID(s string) bool {
	return strings.HasPrefix(s, "S-1-5-21-") || strings.HasPrefix(s, "S-1-12-1-")
}

func systemAccountName(name string) bool {
	u := strings.ToLower(strings.TrimSpace(name))
	if u == "" || u == "localsystem" || u == "system" || u == "iusr" || u == `.\localsystem` {
		return true
	}
	for _, p := range []string{`nt authority\`, `nt service\`, `iis apppool\`, `builtin\`, `font driver host\`, `window manager\`} {
		if strings.HasPrefix(u, p) {
			return true
		}
	}
	return false
}

func accessDenied(err error) bool {
	code, ok := ntStatus(err)
	return ok && (code == ntAccessDenied || code == 5) // 5: ERROR_ACCESS_DENIED, from the service manager
}

func usageError(err error) string {
	if accessDenied(err) {
		return "the administrator account may not read them"
	}
	return "could not be read (" + usageText(err.Error(), 160) + ")"
}

func usageMissing(err error) bool {
	code, ok := ntStatus(err)
	return ok && (code == ntNameNotFound || code == ntPathNotFound)
}

// winPipe opens a named pipe of the server and binds to the interface on it.
func winPipe(c *smb.Connection, pipe, uuid string, major, minor uint16) (*dcerpc.ServiceBind, error) {
	if err := c.TreeConnect("IPC$"); err != nil {
		return nil, err
	}
	f, err := c.OpenFile("IPC$", pipe)
	if err != nil {
		return nil, err
	}
	tr, err := smbtransport.NewSMBTransport(f)
	if err != nil {
		return nil, err
	}
	return dcerpc.Bind(tr, uuid, major, minor, dcerpc.MSRPCUuidNdr)
}

// scmPipe is one pipe to the service manager with the manager opened. The
// library's own GetServiceConfig makes six round trips per service, too many
// for two hundred services on a server across a VPN; this makes two.
type scmPipe struct {
	r  *msscmr.RPCCon
	sc [20]byte
}

type rpcMessage interface{ Marshal() ([]byte, error) }

func openSCM(c *smb.Connection) (*scmPipe, error) {
	b, err := winPipe(c, msscmr.MSRPCSvcCtlPipe, msscmr.MSRPCUuidSvcCtl, msscmr.MSRPCSvcCtlMajorVersion, msscmr.MSRPCSvcCtlMinorVersion)
	if err != nil {
		return nil, err
	}
	p := &scmPipe{r: msscmr.NewRPCCon(b)}
	var res msscmr.ROpenSCManagerWRes
	if err := p.call(msscmr.SvcCtlROpenSCManagerW, &msscmr.ROpenSCManagerWReq{MachineName: "DUMMY", DatabaseName: "ServicesActive", DesiredAccess: msscmr.SCManagerConnect}, &res); err != nil {
		return nil, err
	}
	if res.ReturnCode != 0 {
		return nil, &dcerpc.StatusError{Op: "OpenSCManager", Code: res.ReturnCode, Err: msscmr.ServiceResponseCodeMap[res.ReturnCode]}
	}
	p.sc = res.ContextHandle
	return p, nil
}

func (p *scmPipe) call(op uint16, req rpcMessage, res interface{ Unmarshal([]byte) error }) error {
	b, err := req.Marshal()
	if err != nil {
		return err
	}
	if b, err = p.r.MakeRequest(op, b); err != nil {
		return err
	}
	return res.Unmarshal(b)
}

// config reads whom the service signs in as and how it starts.
func (p *scmPipe) config(service string) (account string, start uint32, err error) {
	var h msscmr.ROpenServiceWRes
	if err := p.call(msscmr.SvcCtlROpenServiceW, &msscmr.ROpenServiceWReq{SCContextHandle: p.sc, ServiceName: service, DesiredAccess: msscmr.ServiceQueryConfig}, &h); err != nil {
		return "", 0, err
	}
	if h.ReturnCode != 0 {
		return "", 0, &dcerpc.StatusError{Op: "OpenService", Code: h.ReturnCode, Err: msscmr.ServiceResponseCodeMap[h.ReturnCode]}
	}
	const most = 8192 // the longest a service's configuration can be (MS-SCMR 3.1.4.17)
	var res msscmr.RQueryServiceConfigWRes
	if err := p.call(msscmr.SvcCtlRQueryServiceConfigW, &msscmr.RQueryServiceConfigWReq{ServiceHandle: h.ContextHandle, BufSize: most}, &res); err != nil {
		return "", 0, err
	}
	if res.ErrorCode != 0 {
		return "", 0, &dcerpc.StatusError{Op: "QueryServiceConfig", Code: res.ErrorCode, Err: msscmr.ServiceResponseCodeMap[res.ErrorCode]}
	}
	return strings.TrimRight(res.ServiceConfig.ServiceStartName, "\x00"), res.ServiceConfig.StartType, nil
}

const errServiceGone = 1060 // ERROR_SERVICE_DOES_NOT_EXIST

// usageServices lists the services that sign in as an account.
func usageServices(ctx context.Context, c *smb.Connection) ([]foundUse, string, error) {
	first, err := openSCM(c)
	if err != nil {
		return nil, "", err
	}
	const everyState = 3
	list, err := first.r.EnumServicesStatus(msscmr.ServiceWin32OwnProcess|msscmr.ServiceWin32ShareProcess, everyState)
	if err != nil {
		return nil, "", err
	}
	var todo []msscmr.EnumServiceStatusW
	for _, s := range list {
		if s.ServiceStatus == nil || s.ServiceStatus.ServiceType&serviceUserType == 0 {
			todo = append(todo, s)
		}
	}
	var mu sync.Mutex
	var out []foundUse
	failed := 0
	// One request at a time per pipe; several pipes for a server that is far away.
	eachOf(ctx, len(todo), func(jobs <-chan int, worker int) {
		p := first
		if worker > 0 {
			var err error
			// Windows listens on a few instances of this pipe at a time.
			for try := 0; ; try++ {
				if p, err = openSCM(c); err == nil {
					break
				}
				if code, _ := ntStatus(err); code != ntPipeNotAvailable || try == 20 || ctx.Err() != nil {
					return // the other pipes do its share
				}
				time.Sleep(50 * time.Millisecond)
			}
		}
		for i := range jobs {
			s := todo[i]
			account, start, err := p.config(s.ServiceName)
			state := "stopped"
			if s.ServiceStatus != nil && s.ServiceStatus.CurrentState != msscmr.ServiceStopped {
				state = "running"
			} else if start == msscmr.ServiceDisabled {
				state = "disabled"
			}
			mu.Lock()
			if err != nil {
				if code, _ := ntStatus(err); code != errServiceGone {
					failed++
				}
			} else if account != "" {
				out = append(out, foundUse{kind: "service", name: s.ServiceName, label: s.DisplayName, state: state, account: account})
			}
			mu.Unlock()
		}
	})
	return out, countNote(failed, "service"), nil
}

func countNote(n int, one string) string {
	switch n {
	case 0:
		return ""
	case 1:
		return "1 " + one + " could not be read"
	}
	return fmt.Sprintf("%d %ss could not be read", n, strings.ReplaceAll(one, " or ", "s or "))
}

// eachOf runs work in usageWorkers goroutines over the numbers 0..n-1 and
// waits. Worker 0 never leaves early, so every number is taken unless ctx ends.
func eachOf(ctx context.Context, n int, work func(jobs <-chan int, worker int)) {
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < min(usageWorkers, n); w++ {
		wg.Add(1)
		go func() { defer wg.Done(); work(jobs, w) }()
	}
	for i := 0; i < n; i++ {
		select {
		case jobs <- i:
		case <-ctx.Done():
			i = n
		}
	}
	close(jobs)
	wg.Wait()
}

var errFileTooBig = errors.New("the file is too big")

func readWinFile(ctx context.Context, c *smb.Connection, path string, max int) ([]byte, error) {
	var b bytes.Buffer
	err := c.RetrieveFileContext(ctx, "ADMIN$", path, 0, func(p []byte) (int, error) {
		if b.Len()+len(p) > max {
			return 0, errFileTooBig
		}
		return b.Write(p)
	})
	return b.Bytes(), err
}

// usageTasks reads the task files: each holds who the task runs as.
func usageTasks(ctx context.Context, c *smb.Connection) ([]foundUse, string, error) {
	if err := c.TreeConnect("ADMIN$"); err != nil {
		return nil, "", err
	}
	var files []string
	var mu sync.Mutex
	failed, cut := 0, false
	// One level of folders at a time, its folders side by side.
	for level := []string{usageTasksDir}; len(level) > 0 && ctx.Err() == nil && !cut; {
		var next []string
		var top error
		eachOf(ctx, len(level), func(jobs <-chan int, _ int) {
			for i := range jobs {
				entries, err := c.ListDirectory("ADMIN$", level[i], "*")
				mu.Lock()
				if err != nil {
					failed++
					top = err
				}
				for _, e := range entries {
					switch {
					case e.Name == "." || e.Name == ".." || e.IsJunction:
					case e.IsDir:
						next = append(next, e.FullPath)
					case len(files) >= usageTasksMax:
						cut = true
					default:
						files = append(files, e.FullPath)
					}
				}
				mu.Unlock()
			}
		})
		if top != nil && level[0] == usageTasksDir {
			return nil, "", top
		}
		level = next
	}
	// Windows' own tasks last: if time runs out, it is those that are missing.
	own := strings.ToLower(usageTasksDir + `\Microsoft\Windows\`)
	sort.SliceStable(files, func(i, j int) bool {
		return !strings.HasPrefix(strings.ToLower(files[i]), own) && strings.HasPrefix(strings.ToLower(files[j]), own)
	})
	var out []foundUse
	eachOf(ctx, len(files), func(jobs <-chan int, _ int) {
		for i := range jobs {
			b, err := readWinFile(ctx, c, files[i], usageTaskFileMax)
			var got []foundUse
			if err == nil {
				got, err = parseTask(strings.TrimPrefix(files[i], usageTasksDir), b)
			}
			mu.Lock()
			if err != nil && !usageMissing(err) { // a task deleted meanwhile is not missing from the answer
				failed++
			}
			out = append(out, got...)
			mu.Unlock()
		}
	})
	note := countNote(failed, "task file or folder")
	if cut {
		note = strings.TrimPrefix(note+fmt.Sprintf("; only the first %d were read", usageTasksMax), "; ")
	}
	return out, note, nil
}

// parseTask gives the accounts whose password Windows saved with the task.
func parseTask(path string, b []byte) ([]foundUse, error) {
	var t struct {
		Principals struct {
			Principal []struct {
				UserID    string `xml:"UserId"`
				LogonType string `xml:"LogonType"`
			} `xml:"Principal"`
		} `xml:"Principals"`
		Settings struct {
			Enabled string `xml:"Enabled"`
		} `xml:"Settings"`
	}
	d := winXML(b)
	if err := d.Decode(&t); err != nil {
		return nil, err
	}
	state := "enabled"
	if v := strings.ToLower(strings.TrimSpace(t.Settings.Enabled)); v == "false" || v == "0" {
		state = "disabled"
	}
	var out []foundUse
	for _, p := range t.Principals.Principal {
		if lt := strings.TrimSpace(p.LogonType); lt != "Password" && lt != "InteractiveTokenOrPassword" {
			continue
		}
		if u := strings.TrimSpace(p.UserID); u != "" {
			out = append(out, foundUse{kind: "task", name: path, state: state, account: u})
		}
	}
	return out, nil
}

// winXML decodes a Windows configuration file: UTF-16 with a byte order mark,
// or UTF-8. The text is decoded here, so the encoding it declares is ignored.
func winXML(b []byte) *xml.Decoder {
	if len(b) >= 2 && (b[0] == 0xff && b[1] == 0xfe || b[0] == 0xfe && b[1] == 0xff) {
		little := b[0] == 0xff
		b = b[2:]
		u := make([]uint16, len(b)/2)
		for i := range u {
			if little {
				u[i] = uint16(b[2*i]) | uint16(b[2*i+1])<<8
			} else {
				u[i] = uint16(b[2*i])<<8 | uint16(b[2*i+1])
			}
		}
		b = []byte(string(utf16.Decode(u)))
	}
	d := xml.NewDecoder(bytes.NewReader(bytes.TrimPrefix(b, []byte("\ufeff"))))
	d.CharsetReader = func(_ string, r io.Reader) (io.Reader, error) { return r, nil }
	return d
}

// usageIIS reads IIS' own configuration: application pools, folders of a site
// that are opened as an account, and the account of anonymous visitors.
func usageIIS(ctx context.Context, c *smb.Connection) ([]foundUse, string, error) {
	if err := c.TreeConnect("ADMIN$"); err != nil {
		return nil, "", err
	}
	b, err := readWinFile(ctx, c, usageIISDir+"applicationHost.config", usageFileMax)
	if err != nil {
		if usageMissing(err) {
			return nil, "", nil // IIS is not installed
		}
		return nil, "", err
	}
	out, err := parseIIS(b)
	if err != nil {
		return nil, "", err
	}
	if r, rerr := readWinFile(ctx, c, usageIISDir+"redirection.config", usageTaskFileMax); rerr == nil && iisRedirected(r) {
		return out, "this server takes its IIS configuration from a shared folder, which is not read", nil
	}
	return out, "", nil
}

func xmlAttr(e xml.StartElement, name string) string {
	for _, a := range e.Attr {
		if strings.EqualFold(a.Name.Local, name) {
			return strings.TrimSpace(a.Value)
		}
	}
	return ""
}

func iisRedirected(b []byte) bool {
	d := winXML(b)
	for {
		tok, err := d.Token()
		if err != nil {
			return false
		}
		if e, ok := tok.(xml.StartElement); ok && e.Name.Local == "configurationRedirection" {
			return strings.EqualFold(xmlAttr(e, "enabled"), "true")
		}
	}
}

// usageXMLDepth is far past IIS' own nesting; up() walks the open elements, so
// a file nested without end would take the connector's time without end.
const usageXMLDepth = 64

func parseIIS(b []byte) ([]foundUse, error) {
	d := winXML(b)
	var stack []xml.StartElement
	// up finds the closest enclosing element of that name.
	up := func(name, attr string) (string, bool) {
		for i := len(stack) - 1; i >= 0; i-- {
			if stack[i].Name.Local == name {
				return xmlAttr(stack[i], attr), true
			}
		}
		return "", false
	}
	var out []foundUse
	for {
		tok, err := d.Token()
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return nil, errors.New("the IIS configuration file is not understood")
		}
		switch e := tok.(type) {
		case xml.EndElement:
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		case xml.StartElement:
			user := xmlAttr(e, "userName")
			switch {
			case user == "":
			case e.Name.Local == "processModel" && strings.EqualFold(xmlAttr(e, "identityType"), "SpecificUser"):
				if _, in := up("applicationPoolDefaults", ""); in {
					out = append(out, foundUse{kind: "iis_pool", name: "Application pool defaults", account: user})
				} else if name, in := up("add", "name"); in {
					out = append(out, foundUse{kind: "iis_pool", name: name, account: user})
				}
			case e.Name.Local == "virtualDirectory" || e.Name.Local == "virtualDirectoryDefaults":
				site, _ := up("site", "name")
				app, _ := up("application", "path")
				path := strings.TrimSuffix(app, "/") + xmlAttr(e, "path")
				if site == "" {
					site = "Site defaults"
				}
				out = append(out, foundUse{kind: "iis_folder", name: strings.TrimSpace(site + " " + path), account: user})
			case e.Name.Local == "anonymousAuthentication":
				where, _ := up("location", "path")
				if where == "" {
					where = "All sites"
				}
				out = append(out, foundUse{kind: "iis_anonymous", name: where, account: user})
			}
			if len(stack) >= usageXMLDepth {
				return nil, errors.New("the IIS configuration file is not understood")
			}
			stack = append(stack, e.Copy())
		}
	}
}

// winNames asks the server's security authority (lsarpc), which asks its
// domain controller for a domain account.
type winNames struct {
	host  string
	r     *mslsad.RPCCon
	sids  map[string]string
	names map[string]string
}

func newWinNames(c *smb.Connection, host string) *winNames {
	n := &winNames{host: host, sids: map[string]string{}, names: map[string]string{}}
	if b, err := winPipe(c, mslsad.MSRPCLsaRpcPipe, mslsad.MSRPCUuidLsaRpc, mslsad.MSRPCLsaRpcMajorVersion, mslsad.MSRPCLsaRpcMinorVersion); err == nil {
		n.r = mslsad.NewRPCCon(b)
	}
	return n
}

func (n *winNames) full(name string) string {
	name = strings.TrimSpace(name)
	if strings.HasPrefix(name, `.\`) && n.host != "" {
		return n.host + name[1:]
	}
	return name
}

func (n *winNames) sid(name string) string {
	key := strings.ToLower(n.full(name))
	if s, ok := n.sids[key]; ok {
		return s
	}
	s := n.lookup(n.full(name))
	if s == "" && strings.HasPrefix(name, `.\`) {
		// A domain controller has no accounts under its own name.
		s = n.lookup(name[2:])
	}
	n.sids[key] = s
	return s
}

func (n *winNames) lookup(name string) string {
	if n.r == nil || name == "" {
		return ""
	}
	res, err := n.r.LsarLookupNames3(mslsad.LsapLookupWksta, []string{name})
	if err != nil || len(res.TranslatedSids) != 1 {
		return ""
	}
	switch t := res.TranslatedSids[0]; t.Use {
	case mslsad.SidTypeUser, mslsad.SidTypeWellKnownGroup, mslsad.SidTypeAlias, mslsad.SidTypeGroup, mslsad.SidTypeComputer:
		return t.Sid
	}
	return ""
}

func (n *winNames) display(sid string) string {
	if s, ok := n.names[sid]; ok {
		return s
	}
	shown := sid
	if n.r != nil {
		if res, err := n.r.LsarLookupSids2(mslsad.LsapLookupWksta, []string{sid}); err == nil && len(res.TranslatedNames) == 1 && res.TranslatedNames[0].Name != "" {
			t := res.TranslatedNames[0]
			if t.Use != mslsad.SidTypeUnknown && t.Use != mslsad.SidTypeInvalid {
				shown = t.Name
				if i := int(t.DomainIndex); i >= 0 && i < len(res.ReferencedDomains) {
					shown = res.ReferencedDomains[i].Name + `\` + t.Name
				}
			}
		}
	}
	n.names[sid] = shown
	return shown
}
