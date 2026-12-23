package test

import (
	"encoding/csv"
	"net/http"
	"strings"
	"testing"
	"time"

	. "cpa-usage-keeper/internal/api"
	"cpa-usage-keeper/internal/entities"
	servicedto "cpa-usage-keeper/internal/service/dto"
)

// A sub-instance event whose key is registered only on the main instance must export the same
// identity the analysis UI shows, instead of falling back to a bare masked value.
func TestUsageEventsExportResolvesKeyRegisteredOnlyOnMainInstance(t *testing.T) {
	provider := &usageEventsStub{exportEvents: []servicedto.UsageEventRecord{{
		ID:          91,
		InstanceID:  "sub-instance",
		Timestamp:   time.Date(2026, 7, 29, 9, 0, 0, 0, time.UTC),
		APIGroupKey: "<redacted>",
	}}}
	router := NewRouter(nil, nil, provider, nil, AuthConfig{}, nil, "", OptionalProviders{
		CPAAPIKeys: &authCPAAPIKeyStub{row: entities.CPAAPIKey{
			ID:         42,
			InstanceID: entities.LegacyCPAInstanceID,
			APIKey:     "<redacted>",
			KeyAlias:   "main-alias",
		}},
	})
	resp := serveAPIGet(router, "/api/v1/usage/events/export?range=24h&format=csv")

	if resp.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d: %s", resp.Code, resp.Body.String())
	}
	records, err := csv.NewReader(strings.NewReader(resp.Body.String())).ReadAll()
	if err != nil {
		t.Fatalf("parse csv export: %v", err)
	}
	if len(records) != 2 {
		t.Fatalf("expected header and one row, got %d records", len(records))
	}
	columnIndexes := map[string]int{}
	for index, column := range records[0] {
		columnIndexes[column] = index
	}
	apiKeyIndex, ok := columnIndexes["api_key"]
	if !ok {
		t.Fatal("expected api_key column in csv header")
	}
	if got := records[1][apiKeyIndex]; got == "" || strings.HasPrefix(got, "<redacted>") {
		t.Fatalf("expected api_key resolved through the main instance registration, got %q", got)
	}
	aliasIndex, ok := columnIndexes["api_key_alias"]
	if !ok {
		t.Fatal("expected api_key_alias column in csv header")
	}
	if got := records[1][aliasIndex]; got != "main-alias" {
		t.Fatalf("expected api_key_alias from the main instance registration, got %q", got)
	}
}
