package main

import (
	"encoding/json"
	"net/http"
)

// The directory endpoints the manager calls (/ldap-test, /ldap-resolve,
// /ldap-groups). Each request names the tenant the manager acts for, and the
// connector must belong to that tenant: a directory's bind password is sent
// in the request, so a manager bug that picked another tenant's connector
// would otherwise hand it to a connector in someone else's network.

// errLdapTenant explains a refused request. The manager shows it as the
// directory's error and never fails over on it.
const (
	errLdapTenantMissing = "the request does not say which tenant it is for"
	errLdapTenantUnknown = "the connector's tenant is not known yet; it is learnt when the connector reconnects"
	errLdapTenantOther   = "the connector belongs to another tenant"
)

// ldapTenantRefusal is "" when the connector may be used for tenantID. An
// offline connector (nil session) passes: the call then fails as "connector
// offline", which the manager fails over on.
func ldapTenantRefusal(s *Session, tenantID string) string {
	if tenantID == "" {
		return errLdapTenantMissing
	}
	if s == nil {
		return ""
	}
	switch t := s.Tenant(); {
	case t == "":
		return errLdapTenantUnknown
	case t != tenantID:
		return errLdapTenantOther
	}
	return ""
}

type ldapRequest struct {
	ConnectorID   string `json:"connectorId"`
	TenantID      string `json:"tenantId"`
	Email         string `json:"email"`
	UserAttribute string `json:"userAttribute"`
	Query         string `json:"query"`
	LdapConfig
}

func registerLdapRoutes(in *http.ServeMux, reg *Registry, secret string) {
	decode := func(w http.ResponseWriter, r *http.Request) (*ldapRequest, *Session, string, bool) {
		if !dpAuthorized(r, secret) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return nil, nil, "", false
		}
		var body ldapRequest
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_body"})
			return nil, nil, "", false
		}
		s := reg.Get(body.ConnectorID)
		return &body, s, ldapTenantRefusal(s, body.TenantID), true
	}
	in.HandleFunc("/ldap-test", func(w http.ResponseWriter, r *http.Request) {
		body, s, refused, ok := decode(w, r)
		if !ok {
			return
		}
		if refused != "" {
			writeJSON(w, http.StatusOK, LdapTestResult{Error: refused})
			return
		}
		writeJSON(w, http.StatusOK, TestLdap(s, body.LdapConfig))
	})
	in.HandleFunc("/ldap-resolve", func(w http.ResponseWriter, r *http.Request) {
		body, s, refused, ok := decode(w, r)
		if !ok {
			return
		}
		if refused != "" {
			writeJSON(w, http.StatusOK, LdapResolveResult{Error: refused})
			return
		}
		writeJSON(w, http.StatusOK, ResolveUser(s, body.LdapConfig, body.Email, body.UserAttribute))
	})
	in.HandleFunc("/ldap-groups", func(w http.ResponseWriter, r *http.Request) {
		body, s, refused, ok := decode(w, r)
		if !ok {
			return
		}
		if refused != "" {
			writeJSON(w, http.StatusOK, LdapGroupSearchResult{Groups: []LdapGroup{}, Error: refused})
			return
		}
		writeJSON(w, http.StatusOK, SearchGroups(s, body.LdapConfig, body.Query))
	})
}
