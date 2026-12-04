package main

import (
	"crypto/ecdh"
	"encoding/json"
	"io"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// Copying saved secrets to the other members of a connector group. A secret
// saved before a connector joined its group is sealed only to the members of
// that time; the control plane asks a member that can open it to seal it again
// to the newcomer's key. The connector opens each one with its own key and
// seals it for the SAME target (the additional data is reused, never taken
// from the request), so a copy only ever opens for the host, port and user it
// was entered for. The plaintext never leaves this process. The same op moves
// the connector's own cv1 copy to the hybrid cv2 format (To names its own key):
// the control plane's re-seal pass (src/lib/vault/upgrade.ts).
const (
	maxResealItems = 2000
	maxResealTo    = 16
)

func reseal(k *ecdh.PrivateKey, req tunnel.ResealRequest) tunnel.ResealResponse {
	if k == nil {
		return tunnel.ResealResponse{Error: "no vault key"}
	}
	if len(req.Items) > maxResealItems {
		return tunnel.ResealResponse{Error: "too many items"}
	}
	own := vaultPublicKeyB64(k)
	out := tunnel.ResealResponse{Items: make([]tunnel.ResealResult, 0, len(req.Items))}
	for _, it := range req.Items {
		res := tunnel.ResealResult{ID: it.ID}
		if len(it.To) == 0 || len(it.To) > maxResealTo {
			res.Error = "bad recipients"
			out.Items = append(out.Items, res)
			continue
		}
		aad := vaultTargetAAD(it.Host, it.Port, it.Username)
		if it.Purpose == "reconcile" {
			aad = vaultReconcileAAD(it.Host, it.Port, it.Username)
		} else if it.Purpose != "" {
			res.Error = "unknown purpose"
			out.Items = append(out.Items, res)
			continue
		}
		plain, err := openSealed(k, it.Sealed, aad)
		if err != nil {
			res.Error = "does not open"
			out.Items = append(out.Items, res)
			continue
		}
		seals := map[string]string{}
		for _, to := range it.To {
			// Its own key: it already has a copy, and makes a new one only to
			// move a cv1 copy to the hybrid cv2 format (always to its own
			// ML-KEM key, never one named in the request).
			if to == own && !(isCv1(it.Sealed) && vaultKemOf(k) != nil) {
				continue
			}
			s, err := sealToKey(to, recipientKem(k, to, it.ToKem), plain, aad)
			if err != nil {
				res.Error = "bad recipient key"
				seals = nil
				break
			}
			seals[to] = s
		}
		res.Seals = seals
		out.Items = append(out.Items, res)
	}
	return out
}

// handleReseal answers one reseal stream.
func handleReseal(st io.ReadWriter, reqBytes []byte) {
	var req tunnel.ResealRequest
	var resp tunnel.ResealResponse
	if err := json.Unmarshal(reqBytes, &req); err != nil {
		resp = tunnel.ResealResponse{Error: "bad request"}
	} else {
		resp = reseal(vaultKey, req)
		copied, keys := 0, map[string]bool{}
		for _, r := range resp.Items {
			if len(r.Seals) > 0 {
				copied++
			}
			for k := range r.Seals {
				keys[k] = true
			}
		}
		// The customer's own record of it, next to the console's audit row.
		logInfo("vault: copied %d saved secret(s) to %d other connector key(s) of this connector's group", copied, len(keys))
	}
	b, _ := json.Marshal(resp)
	_ = tunnel.WriteFrame(st, b)
}
