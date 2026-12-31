package main

import "sync"

// siteTenants remembers which workspace each resource belongs to, as the
// control plane said when the resource was last used, so that an audit event
// names its workspace even when the resource is gone by then.
var siteTenants = &siteTenantMap{m: map[string]string{}}

// A resource id never changes hands, so entries only age out: past the limit
// the map starts again and fills with the resources still in use.
const siteTenantsMax = 50_000

type siteTenantMap struct {
	mu sync.Mutex
	m  map[string]string
}

func (s *siteTenantMap) note(siteID, tenantID string) {
	if siteID == "" || tenantID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.m[siteID]; !ok && len(s.m) >= siteTenantsMax {
		clear(s.m)
	}
	s.m[siteID] = tenantID
}

func (s *siteTenantMap) of(siteID string) string {
	if siteID == "" {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.m[siteID]
}
