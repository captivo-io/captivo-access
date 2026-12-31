package main

import (
	"context"
	"encoding/binary"
	"net"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/kurtserdar/captivo-access/tunnel"
)

func utf16File(s string) []byte {
	b := []byte{0xff, 0xfe}
	for _, u := range utf16.Encode([]rune(s)) {
		b = binary.LittleEndian.AppendUint16(b, u)
	}
	return b
}

func taskFile(logon, user, enabled string) []byte {
	return utf16File(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals><Principal id="Author"><UserId>` + user + `</UserId>` + logon + `</Principal></Principals>
  <Settings><Enabled>` + enabled + `</Enabled></Settings>
  <Actions><Exec><Command>C:\x.exe</Command><Arguments>--token geheim</Arguments></Exec></Actions>
</Task>`)
}

func TestParseTaskKeepsOnlySavedPasswords(t *testing.T) {
	got, err := parseTask(`\Yedek\Gece yedeği`, taskFile("<LogonType>Password</LogonType>", "S-1-5-21-1-2-3-1104", "true"))
	if err != nil || len(got) != 1 || got[0] != (foundUse{kind: "task", name: `\Yedek\Gece yedeği`, state: "enabled", account: "S-1-5-21-1-2-3-1104"}) {
		t.Fatalf("%+v %v", got, err)
	}
	if got, _ := parseTask("x", taskFile("<LogonType>InteractiveTokenOrPassword</LogonType>", "u", "false")); len(got) != 1 || got[0].state != "disabled" {
		t.Fatalf("%+v", got)
	}
	for _, l := range []string{"", "<LogonType>S4U</LogonType>", "<LogonType>InteractiveToken</LogonType>"} {
		if got, err := parseTask("x", taskFile(l, "S-1-5-21-1-2-3-1104", "true")); err != nil || len(got) != 0 {
			t.Fatalf("%s has no saved password: %+v %v", l, got, err)
		}
	}
	if _, err := parseTask("x", []byte("not a task")); err == nil {
		t.Fatal("a file that is not a task must be counted as unread")
	}
}

const iisConfig = `<?xml version="1.0" encoding="UTF-8"?>
<configuration><system.applicationHost>
 <applicationPools>
  <add name="DefaultAppPool" />
  <add name="Shop"><processModel identityType="SpecificUser" userName="CORP\svc-web" password="[enc:IISWASOnlyAesProvider:geheim:enc]" /></add>
  <add name="Old"><processModel identityType="ApplicationPoolIdentity" userName="CORP\left-over" password="geheim" /></add>
  <applicationPoolDefaults><processModel identityType="ApplicationPoolIdentity" userName="" /></applicationPoolDefaults>
 </applicationPools>
 <sites><site name="Shop" id="1"><application path="/"><virtualDirectory path="/" physicalPath="C:\web" /><virtualDirectory path="/files" physicalPath="\\nas\files" userName="CORP\svc-files" password="geheim" /></application></site></sites>
</system.applicationHost>
<system.webServer><security><authentication><anonymousAuthentication enabled="true" userName="IUSR" /></authentication></security></system.webServer>
<location path="Shop/public"><system.webServer><security><authentication><anonymousAuthentication enabled="true" userName="CORP\anon" password="geheim" /></authentication></security></system.webServer></location>
</configuration>`

func TestParseIIS(t *testing.T) {
	got, err := parseIIS([]byte(iisConfig))
	if err != nil {
		t.Fatal(err)
	}
	want := []foundUse{
		{kind: "iis_pool", name: "Shop", account: `CORP\svc-web`},
		{kind: "iis_folder", name: "Shop /files", account: `CORP\svc-files`},
		{kind: "iis_anonymous", name: "All sites", account: "IUSR"},
		{kind: "iis_anonymous", name: "Shop/public", account: `CORP\anon`},
	}
	if len(got) != len(want) {
		t.Fatalf("%+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%d: %+v, want %+v", i, got[i], want[i])
		}
	}
	if _, err := parseIIS([]byte("<configuration><a>")); err == nil {
		t.Fatal("a cut file is not an empty one")
	}
	if iisRedirected([]byte(`<configuration><configurationRedirection /></configuration>`)) || !iisRedirected([]byte(`<configuration><configurationRedirection enabled="true" path="\\x\y" /></configuration>`)) {
		t.Fatal("redirection")
	}
}

type fakeNames map[string]string // lower-case full name -> SID

func (f fakeNames) full(n string) string {
	if strings.HasPrefix(n, `.\`) {
		return "WEB01" + n[1:]
	}
	return n
}
func (f fakeNames) sid(n string) string { return f[strings.ToLower(f.full(n))] }
func (f fakeNames) display(s string) string {
	for n, x := range f {
		if x == s && strings.Contains(n, `\`) {
			return n
		}
	}
	return s
}

func TestJoinUses(t *testing.T) {
	n := fakeNames{
		`corp\svc`: "S-1-5-21-9-9-9-1104", `svc@corp.example`: "S-1-5-21-9-9-9-1104", `web01\svc`: "S-1-5-21-1-1-1-1001",
		`corp\gmsa$`: "S-1-5-21-9-9-9-1200", `corp\other`: "S-1-5-21-9-9-9-1105", `nt service\x`: "S-1-5-80-1",
	}
	uses := []foundUse{
		{kind: "service", name: "Other", account: `CORP\other`},
		{kind: "service", name: "ByUPN", account: "svc@corp.example"},
		{kind: "service", name: "LocalNamesake", account: `.\svc`},
		{kind: "task", name: `\T`, account: "S-1-5-21-9-9-9-1104"},
		{kind: "service", name: "Managed", account: `CORP\gmsa$`},
		{kind: "service", name: "Sys", account: "LocalSystem"},
		{kind: "service", name: "Net", account: `NT AUTHORITY\NetworkService`},
		{kind: "service", name: "Virtual", account: `NT SERVICE\x`},
		{kind: "task", name: `\Gone`, account: "S-1-5-21-9-9-9-7777"},
	}
	got := joinUses(uses, n, usageTarget("svc", "CORP"))
	var s []string
	for _, u := range got {
		m := ""
		if u.Mine {
			m = "*"
		}
		s = append(s, m+u.Name+"="+u.Account)
	}
	want := `*ByUPN=corp\svc *\T=corp\svc Other=corp\other \Gone=S-1-5-21-9-9-9-7777 LocalNamesake=web01\svc`
	if strings.Join(s, " ") != want {
		t.Fatalf("got  %s\nwant %s", strings.Join(s, " "), want)
	}
	// The security authority could not be asked: names are compared as written.
	got = joinUses([]foundUse{{kind: "service", name: "A", account: `.\svc`}, {kind: "service", name: "B", account: `CORP\svc`}}, fakeNames{}, usageTarget("svc", ""))
	if len(got) != 2 || !got[0].Mine || got[0].Name != "A" || got[1].Mine {
		t.Fatalf("%+v", got)
	}
}

func TestEachOfTakesEveryNumberThoughWorkersLeave(t *testing.T) {
	seen := make(chan int, 100)
	eachOf(t.Context(), 100, func(jobs <-chan int, w int) {
		if w > 0 {
			return
		}
		for i := range jobs {
			seen <- i
		}
	})
	if len(seen) != 100 {
		t.Fatal(len(seen))
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	eachOf(ctx, 1000, func(jobs <-chan int, _ int) {
		for range jobs {
		}
	}) // returns
}

func TestAccountUsageRefuses(t *testing.T) {
	allow := &TargetMatcher{open: true}
	k := newVaultTestKey(t)
	for _, r := range []tunnel.RotateRequest{
		{Method: "linux", Host: "h", Port: "22"},
		{Method: "windows", Host: "h", Port: "3389"},
		{Method: "windows", Host: "h", Port: "3389", Reconcile: &tunnel.RotateReconcile{Host: "other", Port: "3389", Username: "a"}},
		{Method: "windows", Host: "h", Port: "3389", Reconcile: &tunnel.RotateReconcile{Host: "h", Port: "3389", Username: "a", SecretKey: true}},
		{Method: "windows", Host: "h", Port: "3389", Reconcile: &tunnel.RotateReconcile{Host: "h", Port: "3389", Username: "a", Sealed: "cv1:x"}},
	} {
		if got := accountUsage(t.Context(), k, allow, r); got.Error == "" {
			t.Fatalf("%+v was not refused", r)
		}
	}
}

// A Windows server: ROT_WIN_ADDR host:port (SMB), ROT_WIN_USER (the account to
// look for), ROT_WIN_DOMAIN (its domain, or empty), ROT_WIN_ADMIN, ROT_WIN_ADMIN_PASS.
func TestWindowsUsageE2E(t *testing.T) {
	addr := os.Getenv("ROT_WIN_ADDR")
	if addr == "" {
		t.Skip("ROT_WIN_ADDR not set")
	}
	host, port, _ := net.SplitHostPort(addr)
	wt := &windowsTarget{host: host, port: port, reconcile: &reconcileSecret{username: os.Getenv("ROT_WIN_ADMIN"), secret: os.Getenv("ROT_WIN_ADMIN_PASS")}}
	at := time.Now()
	r := windowsUsage(t.Context(), wt, os.Getenv("ROT_WIN_USER"), os.Getenv("ROT_WIN_DOMAIN"))
	t.Logf("%s, error %q, unread %q", time.Since(at).Round(time.Millisecond), r.Error, r.Unread)
	for _, u := range r.Uses {
		t.Logf("%+v", u)
	}
	if r.Error != "" {
		t.Fatal(r.Error)
	}
}

func TestParseIISStopsAtADeepFile(t *testing.T) {
	deep := strings.Repeat("<a>", 200_000)
	start := time.Now()
	if _, err := parseIIS([]byte(deep)); err == nil || time.Since(start) > time.Second {
		t.Fatalf("%v after %s", err, time.Since(start))
	}
}
