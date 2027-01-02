package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strings"

	"github.com/coder/websocket"
)

// Who may type into an isolated session is decided here, not by the viewer's
// page: a viewer's half of the RFB conversation with KasmVNC is read message by
// message, and what acts on the desktop (keys, pointer, clipboard, size) goes on
// only while that viewer holds control. What asks for the picture always does.
// The messages are those of KasmVNC's own web client (kasm-browser/Dockerfile
// pins its version); one that isn't known ends the view, since its length, and
// so where the next one starts, isn't known either.

var errRFBUnknown = errors.New("an RFB message this version does not know")

type rfbKind int

const (
	rfbPicture rfbKind = iota // always goes on
	rfbInput                  // goes on while the viewer holds control
	rfbNever                  // never goes on
)

// rfbViewFilter reads one viewer's messages; it is fed whatever arrives, in
// pieces of any size.
type rfbViewFilter struct {
	mayAct func() bool

	shaken int    // steps of the handshake behind us, of 3
	head   []byte // the start of the message being read
	left   int64  // bytes of it still to come
	pass   bool   // whether they go on
	items  int    // binary clipboard: entries still to come
}

// feed returns what of b goes on to KasmVNC.
func (f *rfbViewFilter) feed(b []byte) ([]byte, error) {
	var out []byte
	for len(b) > 0 {
		if f.left > 0 {
			n := min(f.left, int64(len(b)))
			if f.pass {
				out = append(out, b[:n]...)
			}
			f.left -= n
			b = b[n:]
			continue
		}
		f.head = append(f.head, b[0])
		b = b[1:]
		done, err := f.begin()
		if err != nil {
			return out, err
		}
		if done {
			if f.pass {
				out = append(out, f.head...)
			}
			f.head = f.head[:0]
		}
	}
	return out, nil
}

// begin looks at the start of a message. Once it is long enough to tell the
// message's length, it sets left and pass and says true.
func (f *rfbViewFilter) begin() (bool, error) {
	h := f.head
	if f.shaken < 3 {
		// Each step goes on as it comes: the display answers it before the next.
		switch f.shaken {
		case 0: // the version: only those in which the client names the security type
			if len(h) < len("RFB 003.008\n") {
				return false, nil
			}
			if v := string(h); v != "RFB 003.008\n" && v != "RFB 003.007\n" {
				return false, errRFBUnknown
			}
		case 1: // the security type: "None" is all the display offers
			if h[0] != 1 {
				return false, errRFBUnknown
			}
		}
		// Then ClientInit, one byte.
		f.shaken++
		f.pass = true
		return true, nil
	}
	if f.items > 0 { // binary clipboard entry: type length, type, data length, data
		n := 1 + int(h[0])
		if len(h) < n+4 {
			return false, nil
		}
		f.items--
		f.left = int64(binary.BigEndian.Uint32(h[n:]))
		return true, nil // pass stays as the message began
	}
	need, length, kind := 1, int64(0), rfbPicture
	switch h[0] {
	case 0: // SetPixelFormat
		length = 20
	case 2: // SetEncodings
		if need = 4; len(h) >= need {
			length = 4 + 4*int64(binary.BigEndian.Uint16(h[2:]))
		}
	case 3, 150: // FramebufferUpdateRequest, EnableContinuousUpdates
		length = 10
	case 4: // KeyEvent
		length, kind = 8, rfbInput
	case 5: // PointerEvent, with KasmVNC's 16-bit buttons and its wheel
		length, kind = 11, rfbInput
	case 6: // ClientCutText; a negative length marks the extended clipboard
		kind = rfbInput
		if need = 8; len(h) >= need {
			n := int64(int32(binary.BigEndian.Uint32(h[4:])))
			length = 8 + max(n, -n)
		}
	case 178: // RequestStats
		length = 4
	case 179: // FrameStats
		length = 12
	case 180: // BinaryClipboard
		kind = rfbInput
		if need = 2; len(h) >= need {
			f.items = int(h[1])
			length = 2
		}
	case 181: // UpgradeToUdp: the picture travels on this websocket only
		kind = rfbNever
		if need = 3; len(h) >= need {
			length = 3 + int64(binary.BigEndian.Uint16(h[1:]))
		}
	case 182: // SubscribeUnixRelay
		kind = rfbInput
		if need = 2; len(h) >= need {
			length = 2 + int64(h[1])
		}
	case 183: // UnixRelay
		kind = rfbInput
		if need = 2; len(h) >= need {
			if need = 2 + int(h[1]) + 4; len(h) >= need {
				length = int64(need) + int64(binary.BigEndian.Uint32(h[need-4:]))
			}
		}
	case 184: // VideoEncoders
		if need = 2; len(h) >= need {
			length = 2 + 4*int64(h[1])
		}
	case 185: // KeepAlive
		length = 1
	case 188: // DirectMouseEvent
		length, kind = 10, rfbInput
	case 248: // ClientFence
		if need = 9; len(h) >= need {
			length = 9 + int64(h[8])
		}
	case 251: // SetDesktopSize
		kind = rfbInput
		if need = 8; len(h) >= need {
			length = 8 + 16*int64(h[6])
		}
	case 252: // SetMaxVideoResolution
		length, kind = 5, rfbInput
	case 255: // QEMU: its extended key event is the only one the client sends
		kind = rfbInput
		if need = 2; len(h) >= need {
			if h[1] != 0 {
				return false, errRFBUnknown
			}
			length = 12
		}
	default:
		return false, errRFBUnknown
	}
	if len(h) < need {
		return false, nil
	}
	f.left = length - int64(len(h))
	f.pass = kind == rfbPicture || (kind == rfbInput && f.mayAct())
	return true, nil
}

// relayKasmView joins a viewer's websocket to the session's display, its input
// passing the filter.
func relayKasmView(ls *liveSession, viewer watcher, addr string, dial func() (net.Conn, error), w http.ResponseWriter, r *http.Request) {
	ctx, done := ls.watch(r.Context(), viewer)
	defer done()
	// Control the viewer holds goes back to the user when it leaves.
	defer ls.releaseControl(viewer.id)
	var protocols []string
	if strings.Contains(r.Header.Get("Sec-Websocket-Protocol"), "binary") {
		protocols = []string{"binary"} // what KasmVNC's client asks for
	}
	tr := &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return dial() }}
	defer tr.CloseIdleConnections()
	h := http.Header{"Origin": {"http://" + addr}}   // KasmVNC takes no websocket without one
	if a := r.Header.Get("Authorization"); a != "" { // the display's password (setKasmVNCAuth)
		h.Set("Authorization", a)
	}
	up, _, err := websocket.Dial(ctx, "ws://"+addr+"/websockify", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: tr}, HTTPHeader: h, Subprotocols: protocols,
	})
	if err != nil {
		log.Printf("kasm-view session=%s: display unreachable: %v", ls.id, err)
		http.Error(w, "session display unreachable", http.StatusBadGateway)
		return
	}
	defer up.CloseNow()
	up.SetReadLimit(-1) // the picture: streamed, never held
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, Subprotocols: protocols})
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(32 << 20)

	errc := make(chan error, 2)
	go func() { errc <- copyWebsocket(ctx, c, up) }()
	go func() {
		f := &rfbViewFilter{mayAct: func() bool { return ls.viewerInputAllowed(viewer.id) }}
		for {
			_, b, err := c.Read(ctx)
			if err != nil {
				errc <- err
				return
			}
			out, ferr := f.feed(b)
			if len(out) > 0 {
				if err := up.Write(ctx, websocket.MessageBinary, out); err != nil {
					errc <- err
					return
				}
			}
			if ferr != nil {
				errc <- ferr
				return
			}
		}
	}()
	if err := <-errc; errors.Is(err, errRFBUnknown) {
		log.Printf("kasm-view session=%s: view ended: %v", ls.id, err)
	}
}

// copyWebsocket streams messages from src to dst.
func copyWebsocket(ctx context.Context, dst, src *websocket.Conn) error {
	for {
		typ, r, err := src.Reader(ctx)
		if err != nil {
			return err
		}
		w, err := dst.Writer(ctx, typ)
		if err != nil {
			return err
		}
		if _, err := io.Copy(w, r); err != nil {
			return err
		}
		if err := w.Close(); err != nil {
			return err
		}
	}
}
