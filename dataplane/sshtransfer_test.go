package main

import (
	"strings"
	"testing"
)

func TestClassifyTransfer(t *testing.T) {
	const up, down = true, false
	for _, c := range []struct {
		cmd    string
		kind   transferKind
		upload bool
	}{
		// What OpenSSH, PuTTY, WinSCP and rsync send.
		{"scp -t /srv/in", copyTransferCmd, up}, {"scp -v -r -p -d -t -- '/srv/my files'", copyTransferCmd, up}, {"/usr/bin/scp -f report\\ 1.pdf", copyTransferCmd, down},
		{`scp -r -p -d -t "/home/ops"`, copyTransferCmd, up}, {"scp -rf logs/*.gz", copyTransferCmd, down}, {"scp -f -- -t", copyTransferCmd, down},
		{"rsync --server -vlogDtpre.iLsfxCIvu . /srv/in/", copyTransferCmd, up}, {"rsync --server --sender -logDtpre.iLsfxC . logs/", copyTransferCmd, down},
		{"rsync --server -x . dir--sender", copyTransferCmd, up},
		{"/usr/lib/openssh/sftp-server", sftpTransferCmd, false}, {"internal-sftp", sftpTransferCmd, false}, {"exec sftp-server", sftpTransferCmd, false},
		{"sudo -u root /usr/libexec/sftp-server -l INFO", sftpTransferCmd, false}, {"sudo -n /usr/lib/openssh/sftp-server -e", sftpTransferCmd, false},
		{"test -x /usr/lib/sftp-server && exec /usr/lib/sftp-server\ntest -x /usr/local/lib/sftp-server && exec /usr/local/lib/sftp-server\nexec sftp-server", sftpTransferCmd, false},
		// Ordinary commands.
		{"uptime", notTransfer, false}, {"man sftp-server", notTransfer, false}, {"ls -l /usr/lib/openssh/sftp-server", notTransfer, false}, {"exec sftp-server-check", notTransfer, false},
		// Something else behind a transfer's name.
		{"id >&2; cat /etc/passwd >&2; exec sftp-server", mixedTransferCmd, false}, {"sftp-server ; id >&2", mixedTransferCmd, false}, {"sftp-server $(id >&2)", mixedTransferCmd, false},
		{"sftp-server \"`id >&2`\"", mixedTransferCmd, false}, {"sftp-server\nbash -i", mixedTransferCmd, false}, {"bash\nexec sftp-server", mixedTransferCmd, false},
		{"test -x /tmp/sftp-server && exec /tmp/sftp-server\nexec sftp-server", mixedTransferCmd, false}, {"test -x /usr/lib/sftp-server && exec /tmp/x\nexec sftp-server", mixedTransferCmd, false},
		{"scp -f x; bash", mixedTransferCmd, false}, {"scp -f x & bash", mixedTransferCmd, false}, {"scp -f x || bash", mixedTransferCmd, false}, {"scp -t ${x@P}", mixedTransferCmd, false},
		{"rsync --server . x\nbash", mixedTransferCmd, false}, {"rsync --server --daemon --config=evil .", mixedTransferCmd, false},
		// The user's own program of that name, or one a wrapper starts.
		{"/home/ops/scp -f x", mixedTransferCmd, false}, {"./scp -f x", mixedTransferCmd, false}, {"/usr/lib/../../tmp/sftp-server", mixedTransferCmd, false}, {"~/sftp-server", mixedTransferCmd, false},
		{"env -Ssh sftp-server", mixedTransferCmd, false}, {"scp -S ./evil a b:c -f", mixedTransferCmd, false}, {"/usr/bi?/scp -f x", mixedTransferCmd, false},
		// Two directions: the rule and the server could disagree.
		{"scp -t -f x", mixedTransferCmd, false}, {"scp -tf x", mixedTransferCmd, false}, {"scp -t . -f", mixedTransferCmd, false},
		{"scp -t {-f,x}", mixedTransferCmd, false}, {"scp -i key -oStrictHostKeyChecking=no a b:c", notTransfer, false}, {"rsync --server -r . in --sender", mixedTransferCmd, false}, {"scp -f 'open", mixedTransferCmd, false},
	} {
		if kind, upload := classifyTransfer(c.cmd); kind != c.kind || upload != c.upload {
			t.Errorf("%q: kind %d upload %v, want %d %v", c.cmd, kind, upload, c.kind, c.upload)
		}
	}
}

// A transfer's bytes are not recorded, so nothing else may run behind its name,
// and what it says on stderr is kept.
func TestRecordedSSHKeepsNothingBehindATransfer(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, FileTransfer: "allow", Username: "ops", Secret: "pw", SecretKind: "PASSWORD"})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	for _, cmd := range []string{"id >&2; exec sftp-server", "scp -f x; bash"} {
		s, _ := c.NewSession()
		if out, err := s.Output(cmd); err == nil || strings.Contains(string(out), "ran:") {
			t.Fatalf("%q ran: %q %v", cmd, out, err)
		}
	}
	s, _ := c.NewSession()
	if out, _ := s.CombinedOutput("/usr/lib/openssh/sftp-server"); !strings.Contains(string(out), "said beside") {
		t.Fatalf("the file server did not start: %q", out)
	}
	c.Close()
	waitFor(t, func() bool { return len(r.hub.List()) == 0 })
	waitFor(t, func() bool { return strings.Contains(r.conn.stream(t), "said beside the files") })
	for _, want := range []string{"a command of its own: scp -f x; bash", "File transfer (SFTP) started: /usr/lib/openssh/sftp-server"} {
		if !strings.Contains(r.conn.stream(t), want) {
			t.Errorf("the recording lacks %q", want)
		}
	}
	if reasons := strings.Join(auditReasons(r.audit), "|"); strings.Count(reasons, "native_ssh_transfer_mixed") != 2 {
		t.Errorf("audit: %s", reasons)
	}
}
