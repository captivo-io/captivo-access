package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

// A native RDP ticket is what the manager puts in a downloaded .rdp file as the
// RD Gateway access token (gatewayaccesstoken): who, which resource, until when.
// It is signed with a key both sides derive from DATAPLANE_SECRET, so the
// gateway checks it without a round trip. The manager also registers each
// ticket's nonce with the sign-in it was issued from (POST /rdp-ticket,
// ticketauth.go): the gateway refuses a ticket it holds no sign-in for, or
// whose sign-in ended. The sign-in and the grant are checked against the
// manager when the tunnel opens and every minute after (recheck.go).
// Format: "cr1." + b64url(json) + "." + b64url(HMAC-SHA256(key, "cr1." + b64url(json))).
// The manager side is src/lib/gateway/rdp-ticket.ts.

const rdpTicketPrefix = "cr1."

type rdpTicket struct {
	TenantID string `json:"t"`
	SiteID   string `json:"s"`
	UserID   string `json:"u"`
	Exp      int64  `json:"e"` // unix seconds
	Nonce    string `json:"n"`
}

var (
	errTicketMalformed = errors.New("malformed ticket")
	errTicketSignature = errors.New("bad ticket signature")
	errTicketExpired   = errors.New("ticket expired")
)

func rdpTicketKey(secret string) []byte {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte("captivo-rdp-ticket-v1"))
	return m.Sum(nil)
}

func verifyRdpTicket(secret, token string, now time.Time) (rdpTicket, error) {
	var t rdpTicket
	if secret == "" || !strings.HasPrefix(token, rdpTicketPrefix) {
		return t, errTicketMalformed
	}
	rest := token[len(rdpTicketPrefix):]
	dot := strings.IndexByte(rest, '.')
	if dot <= 0 || dot == len(rest)-1 {
		return t, errTicketMalformed
	}
	body, sig := rest[:dot], rest[dot+1:]
	got, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil {
		return t, errTicketMalformed
	}
	m := hmac.New(sha256.New, rdpTicketKey(secret))
	m.Write([]byte(rdpTicketPrefix + body))
	if !hmac.Equal(got, m.Sum(nil)) {
		return t, errTicketSignature
	}
	raw, err := base64.RawURLEncoding.DecodeString(body)
	if err != nil || json.Unmarshal(raw, &t) != nil || t.SiteID == "" || t.UserID == "" || t.TenantID == "" {
		return rdpTicket{}, errTicketMalformed
	}
	if now.Unix() >= t.Exp {
		// Signed, so it is a real one: who it was is kept for the audit.
		return t, errTicketExpired
	}
	return t, nil
}

// rdpTicketMaxAge caps how long a registered ticket starts sessions, whatever
// the manager asked: the file's own expiry is two minutes too.
const rdpTicketMaxAge = 2 * time.Minute

// serveRdpTicket is POST /rdp-ticket on the internal listener: before handing
// out a .rdp file the manager registers its ticket's nonce with the sign-in it
// was downloaded from (a console session's token and id, or an agent token's).
func serveRdpTicket(tickets *ticketStore, secret string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !dpAuthorized(r, secret) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var body struct {
			Nonce        string    `json:"nonce"`
			TenantID     string    `json:"tenantId"`
			SiteID       string    `json:"siteId"`
			UserID       string    `json:"userId"`
			ExpiresAt    time.Time `json:"expiresAt"`
			SessionToken string    `json:"sessionToken"`
			SessionID    string    `json:"sessionId"`
			AgentToken   string    `json:"agentToken"`
			AgentTokenID string    `json:"agentTokenId"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil || len(body.Nonce) < 8 || body.SiteID == "" || body.UserID == "" || body.TenantID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "reason": "invalid_body"})
			return
		}
		si, ok := signInFromBody(body.SessionToken, body.SessionID, body.AgentToken, body.AgentTokenID)
		if !ok {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "reason": "no_sign_in"})
			return
		}
		exp := body.ExpiresAt
		if max := time.Now().Add(rdpTicketMaxAge); exp.IsZero() || exp.After(max) {
			exp = max
		}
		tickets.Add(issuedTicket{Code: rdpBindingKey(body.Nonce), TenantID: body.TenantID, SiteID: body.SiteID, UserID: body.UserID, SignIn: si, Exp: exp})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	}
}
