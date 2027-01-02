/*
 * Run at image build time against the patched libguac-terminal: the line as it
 * stands when its first key comes (the prompt) and when the application ends it
 * after Enter must each be told of, whatever edited it in between. The
 * image does not build if this fails.
 */
#include <guacamole/client.h>
#include <guacamole/socket.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include "terminal/terminal.h"
#include "terminal/terminal-priv.h"

static guac_terminal* term;
static FILE* out;
static long seen = 0;

static void key(int keysym) {
    guac_terminal_send_key(term, keysym, 1);
    guac_terminal_send_key(term, keysym, 0);
}

static void show(const char* text) {
    guac_terminal_write(term, text, strlen(text));
}

/* The notices sent since the last check must be exactly these. */
static int check(const char* name, const char* want) {
    static char buf[1 << 20];
    char got[1 << 14] = {0};
    guac_socket_flush(term->client->socket);
    fseek(out, seen, SEEK_SET);
    size_t n = fread(buf, 1, sizeof(buf) - 1, out);
    seen += n;
    for (size_t i = 0; i < n; i++)
        if (buf[i] == '\0') buf[i] = ' ';
    buf[n] = '\0';
    for (char* p = buf; (p = strstr(p, "12.captivo-line,")) != NULL; ) {
        char* end = strchr(p, ';');
        if (end == NULL) break;
        strncat(got, p + 16, end - p - 15);
        p = end;
    }
    if (strcmp(got, want) != 0) {
        fprintf(stderr, "FAIL %s: got \"%s\" want \"%s\"\n", name, got, want);
        return 1;
    }
    printf("ok   %s\n", name);
    return 0;
}

int main(void) {
    out = tmpfile();
    guac_client* client = guac_client_alloc();
    client->socket = guac_socket_open(fileno(out));
    guac_terminal_options* opts = guac_terminal_options_create(800, 200, 96);
    term = guac_terminal_create(client, opts);
    term->started = true;
    setvbuf(stdout, NULL, _IONBF, 0);
    int failed = 0;

    show("$ ");
    failed += check("nothing typed", "");
    key(0xFF52); /* Up */
    show("id");
    key(0xFF52);
    show("\b\bdf -h");
    key(0xFF0D);
    show("\r\nroot\r\n$ ");
    failed += check("a line from the history", "1.p,2.$ ,0.;1.r,0.,7.$ df -h;");

    key(0xFF09); /* Tab: characters of several bytes */
    show("\xC3\xA7\xE4\xB8\x96");
    key(0xFF0D);
    show("\n");
    failed += check("characters of several bytes, the cursor behind them", "1.p,2.$ ,0.;1.r,4.$ \xC3\xA7\xE4\xB8\x96,0.;");

    show("\r$ ");
    key('a');
    show("a");
    key(0xFF0D);
    key('b'); /* typed ahead */
    show("\r\nx\r\n$ b");
    key('c');
    failed += check("typed ahead", "1.p,2.$ ,0.;1.r,0.,3.$ a;1.p,3.$ b,0.;");

    guac_terminal_send_key(term, 0xFFE3, 1);
    key('c');
    guac_terminal_send_key(term, 0xFFE3, 0);
    show("^C\r\n$ ");
    key('x');
    failed += check("Ctrl+C: a new prompt", "1.p,2.$ ,0.;");
    show("\r\n");
    failed += check("a line ended without Enter", "");

    guac_terminal_send_key(term, 0xFFE3, 1);
    key('c');
    guac_terminal_send_key(term, 0xFFE3, 0);

    /* zsh after Ctrl+R: the line is left with a move, not a line feed */
    show("\x1b[2J\x1b[H$ ");
    guac_terminal_set_xterm_keys(term, true);
    key(0xFF52);
    guac_terminal_set_xterm_keys(term, false);
    show("id\r\nsearch\x1b[A\r\x1b[4C");
    key(0xFF0D);
    show("\x1b[1B\rroot\r\n");
    failed += check("a line left with a move", "1.p,2.$ ,0.;1.d,4.$ id,0.;1.r,0.,6.rootch;");

    show("\x1b[2J\x1b[H$ ");
    guac_terminal_send_key(term, 0xFFE3, 1);
    key('c');
    guac_terminal_send_key(term, 0xFFE3, 0);
    failed += check("Ctrl+C on an empty line", "1.p,2.$ ,0.;");
    show("\r\n\x1b[?1049h~");
    key('q');
    key(0xFF0D);
    show("\r\n");
    failed += check("a full-screen program", "");
    show("\x1b[?1049l\r\n");

    show("\x1b[2J\x1b[H$ ");
    key(0xFF52);
    show("reboot");
    key(CAPTIVO_KEY_ASK_LINE);
    failed += check("the line, when asked", "1.p,2.$ ,0.;1.q,8.$ reboot,0.;");

    /* A command longer than the terminal is wide is one line. */
    char line[300];
    memset(line, 'w', sizeof(line) - 1);
    line[sizeof(line) - 1] = '\0';
    key(0xFF52);
    show(line);
    key(0xFF0D);
    show("\r\n");
    guac_socket_flush(client->socket);
    static char all[1 << 20];
    fseek(out, seen, SEEK_SET);
    size_t n = fread(all, 1, sizeof(all) - 1, out);
    for (size_t i = 0; i < n; i++)
        if (all[i] == '\0') all[i] = ' ';
    char* r = strstr(all, "12.captivo-line,1.r,");
    int w = 0;
    for (; r && *r != ';'; r++)
        w += *r == 'w';
    if (w != 299) {
        fprintf(stderr, "FAIL a wrapped line: %d of 299\n", w);
        failed++;
    }
    else
        printf("ok   a wrapped line\n");

    /* Not freed: see osc_test.c. */
    return failed ? 1 : 0;
}
