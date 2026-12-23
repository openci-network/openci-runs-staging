package test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"cpa-usage-keeper/internal/config"
	"cpa-usage-keeper/internal/entities"
	"cpa-usage-keeper/internal/repository"
	"cpa-usage-keeper/internal/service"

	keeperapi "cpa-usage-keeper/internal/api"
	"gorm.io/gorm"
)

func TestCPAAPIKeyRoutesReturnDisplayDataWithoutRawKeys(t *testing.T) {
	db := openAPITestDatabase(t)
	if err := repository.SyncCPAAPIKeys(db, []string{"sk-alpha123456", "sk-beta654321"}, time.Date(2026, 5, 13, 10, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("seed API keys: %v", err)
	}
	if err := repository.UpdateCPAAPIKeyAlias(db, 1, "Primary Key"); err != nil {
		t.Fatalf("seed alias: %v", err)
	}
	router := keeperapi.NewRouter(nil, nil, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{CPAAPIKeys: service.NewCPAAPIKeyService(db)})

	resp := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/api-keys", nil)
	router.ServeHTTP(resp, req)

	if resp.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d body=%s", resp.Code, resp.Body.String())
	}
	body := resp.Body.String()
	if strings.Contains(body, "sk-alpha123456") || strings.Contains(body, "sk-beta654321") || strings.Contains(body, "apiKey") || strings.Contains(body, "api_key") {
		t.Fatalf("response leaked raw key data: %s", body)
	}
	var parsed struct {
		Items []struct {
			ID           string  `json:"id"`
			KeyAlias     string  `json:"keyAlias"`
			DisplayKey   string  `json:"displayKey"`
			Label        string  `json:"label"`
			LastSyncedAt *string `json:"lastSyncedAt"`
		} `json:"items"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(parsed.Items) != 2 {
		t.Fatalf("expected two API key rows, got %+v", parsed.Items)
	}
	if parsed.Items[0].ID != "1" || parsed.Items[0].KeyAlias != "Primary Key" || parsed.Items[0].DisplayKey != "sk-*********123456" || parsed.Items[0].Label != "Primary Key" || parsed.Items[0].LastSyncedAt == nil {
		t.Fatalf("unexpected aliased row: %+v", parsed.Items[0])
	}
	if parsed.Items[1].ID != "2" || parsed.Items[1].KeyAlias != "" || parsed.Items[1].DisplayKey != "sk-*********654321" || parsed.Items[1].Label != "sk-*********654321" {
		t.Fatalf("unexpected fallback row: %+v", parsed.Items[1])
	}
}

func TestCPAAPIKeyListMergesCollidingKeysOnlyInAllInstanceView(t *testing.T) {
	db := openCPAAPIKeyAPITestDatabase(t)
	now := time.Date(2026, 8, 3, 12, 0, 0, 0, time.UTC)
	instanceA := "0198aa10-4d88-7a20-8f4e-8c8de4a9cb11"
	instanceB := "0198aa10-4d88-7a20-8f4e-8c8de4a9cb22"
	for _, instance := range []entities.CPAInstance{{ID: instanceA, DisplayName: "A", Enabled: true, CreatedAt: now, UpdatedAt: now}, {ID: instanceB, DisplayName: "B", Enabled: true, CreatedAt: now, UpdatedAt: now}} {
		if err := db.Create(&instance).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, instanceID := range []string{instanceA, instanceB} {
		if err := repository.SyncCPAAPIKeysForInstance(db, instanceID, []string{"akf1_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}, now); err != nil {
			t.Fatal(err)
		}
	}
	instanceService := service.NewCPAInstanceServiceWithDB(repository.NewCPAInstanceRepository(db))
	router := keeperapi.NewRouter(nil, nil, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{CPAInstances: instanceService, CPAAPIKeys: service.NewCPAAPIKeyService(db)})

	list := func(query string) string {
		t.Helper()
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/v1/usage/api-keys?"+query, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
		}
		return response.Body.String()
	}

	scoped := list("instance_id=" + instanceA)
	if !strings.Contains(scoped, `"instanceId":"`+instanceA+`"`) {
		t.Fatalf("missing instance A in scoped view: %s", scoped)
	}
	if strings.Contains(scoped, instanceB) {
		t.Fatalf("instance B leaked into A response: %s", scoped)
	}

	merged := list("instance_id=all")
	if count := strings.Count(merged, `"instanceId":"`); count != 1 {
		t.Fatalf("all-instance view returned %d rows, want 1: %s", count, merged)
	}
}

func TestCPAAPIKeySettingsRouteHonorsPlaintextPolicy(t *testing.T) {
	db := openAPITestDatabase(t)
	const primaryKey, secondaryKey = "sk-alpha123456", "sk-beta654321"
	syncedAt := time.Date(2026, 5, 13, 10, 0, 0, 0, time.UTC)
	if err := repository.SyncCPAAPIKeys(db, []string{primaryKey, secondaryKey}, syncedAt); err != nil {
		t.Fatalf("seed API keys: %v", err)
	}
	if err := repository.UpdateCPAAPIKeyAlias(db, 1, "Primary Key"); err != nil {
		t.Fatalf("seed alias: %v", err)
	}
	provider := service.NewCPAAPIKeyService(db)

	for _, tc := range []struct {
		name             string
		hidePlaintext    bool
		wantPrimaryKey   string
		wantSecondaryKey string
	}{
		{name: "default", wantPrimaryKey: primaryKey, wantSecondaryKey: secondaryKey},
		{name: "hidden", hidePlaintext: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			router := keeperapi.NewRouter(nil, nil, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{
				CPAAPIKeys: provider, HideAPIKeyPlaintext: tc.hidePlaintext,
			})
			resp := serveAPIGet(router, "/api/v1/usage/api-keys/settings")
			if resp.Code != http.StatusOK || resp.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("expected status 200 and no-store, got %d headers=%v", resp.Code, resp.Header())
			}
			body := resp.Body.String()
			if tc.hidePlaintext && (strings.Contains(body, `"apiKey"`) || strings.Contains(body, primaryKey) || strings.Contains(body, secondaryKey)) {
				t.Fatalf("response leaked plaintext key data: %s", body)
			}
			var parsed struct {
				HideAPIKeyPlaintext *bool `json:"hideApiKeyPlaintext"`
				Items               []struct {
					ID           string  `json:"id"`
					APIKey       string  `json:"apiKey"`
					KeyAlias     string  `json:"keyAlias"`
					DisplayKey   string  `json:"displayKey"`
					Label        string  `json:"label"`
					LastSyncedAt *string `json:"lastSyncedAt"`
				} `json:"items"`
			}
			if err := json.Unmarshal(resp.Body.Bytes(), &parsed); err != nil {
				t.Fatalf("decode response: %v", err)
			}
			if parsed.HideAPIKeyPlaintext == nil || *parsed.HideAPIKeyPlaintext != tc.hidePlaintext {
				t.Fatalf("expected hideApiKeyPlaintext=%t in %s", tc.hidePlaintext, body)
			}
			if len(parsed.Items) != 2 {
				t.Fatalf("expected two API key rows, got %+v", parsed.Items)
			}
			if parsed.Items[0].ID != "1" || parsed.Items[0].APIKey != tc.wantPrimaryKey || parsed.Items[0].KeyAlias != "Primary Key" || parsed.Items[0].DisplayKey != "sk-*********123456" || parsed.Items[0].Label != "Primary Key" || parsed.Items[0].LastSyncedAt == nil {
				t.Fatalf("unexpected aliased settings row: %+v", parsed.Items[0])
			}
			if parsed.Items[1].ID != "2" || parsed.Items[1].APIKey != tc.wantSecondaryKey || parsed.Items[1].KeyAlias != "" || parsed.Items[1].DisplayKey != "sk-*********654321" || parsed.Items[1].Label != "sk-*********654321" {
				t.Fatalf("unexpected fallback settings row: %+v", parsed.Items[1])
			}
		})
	}
}

func TestCPAAPIKeyRoutesNormalizeStaleDisplayKeys(t *testing.T) {
	db := openAPITestDatabase(t)
	if err := db.Create(&entities.CPAAPIKey{
		APIKey:     "sk-BabcdefghijklmnopqrstuvwxyzmaWyTA",
		DisplayKey: "sk-B********************************maWy",
	}).Error; err != nil {
		t.Fatalf("seed stale API key: %v", err)
	}
	router := keeperapi.NewRouter(nil, nil, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{CPAAPIKeys: service.NewCPAAPIKeyService(db)})

	resp := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/api-keys", nil)
	router.ServeHTTP(resp, req)

	if resp.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d body=%s", resp.Code, resp.Body.String())
	}
	var parsed struct {
		Items []struct {
			DisplayKey string `json:"displayKey"`
			Label      string `json:"label"`
		} `json:"items"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(parsed.Items) != 1 || parsed.Items[0].DisplayKey != "sk-*********maWyTA" || parsed.Items[0].Label != "sk-*********maWyTA" {
		t.Fatalf("expected canonical display data, got %+v", parsed.Items)
	}
}

func TestCPAAPIKeyOptionsReturnActiveLabels(t *testing.T) {
	db := openAPITestDatabase(t)
	if err := repository.SyncCPAAPIKeys(db, []string{"sk-alpha123456", "sk-beta654321"}, time.Date(2026, 5, 13, 10, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("seed API keys: %v", err)
	}
	if err := repository.UpdateCPAAPIKeyAlias(db, 1, "Primary Key"); err != nil {
		t.Fatalf("seed alias: %v", err)
	}
	if err := repository.SyncCPAAPIKeys(db, []string{"sk-alpha123456"}, time.Date(2026, 5, 13, 11, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("delete missing key: %v", err)
	}
	router := keeperapi.NewRouter(nil, nil, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{CPAAPIKeys: service.NewCPAAPIKeyService(db)})

	resp := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/api-keys/options", nil)
	router.ServeHTTP(resp, req)

	if resp.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d body=%s", resp.Code, resp.Body.String())
	}
	var parsed struct {
		Options []struct {
			ID         string `json:"id"`
			InstanceID string `json:"instanceId"`
			DisplayKey string `json:"displayKey"`
			Label      string `json:"label"`
		} `json:"options"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(parsed.Options) != 1 || parsed.Options[0].ID != "1" || parsed.Options[0].InstanceID == "" || parsed.Options[0].DisplayKey != "sk-*********123456" || parsed.Options[0].Label != "Primary Key" {
		t.Fatalf("unexpected options: %+v", parsed.Options)
	}
	var raw struct {
		Options []map[string]any `json:"options"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode raw response: %v", err)
	}
	for _, option := range raw.Options {
		for _, key := range []string{"keyAlias", "lastSyncedAt"} {
			if _, ok := option[key]; ok {
				t.Fatalf("options response included settings-only field %q: %s", key, resp.Body.String())
			}
		}
	}
}

func TestUpdateCPAAPIKeyAliasUpdatesAndClearsAlias(t *testing.T) {
	db := openAPITestDatabase(t)
	if err := repository.SyncCPAAPIKeys(db, []string{"sk-alpha123456"}, time.Date(2026, 5, 13, 10, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("seed API keys: %v", err)
	}
	router := keeperapi.NewRouter(nil, nil, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{CPAAPIKeys: service.NewCPAAPIKeyService(db)})

	for _, tc := range []struct{ body, want string }{
		{`{"keyAlias":"  Primary Key  "}`, "Primary Key"},
		{`{"keyAlias":""}`, ""},
	} {
		resp := serveCredentialMutation(router, http.MethodPatch, "/api/v1/usage/api-keys/1", tc.body)
		if resp.Code != http.StatusOK {
			t.Fatalf("expected status 200, got %d body=%s", resp.Code, resp.Body.String())
		}
		rows, err := repository.ListActiveCPAAPIKeys(db)
		if err != nil {
			t.Fatalf("ListActiveCPAAPIKeys returned error: %v", err)
		}
		if len(rows) != 1 || rows[0].KeyAlias != tc.want {
			t.Fatalf("unexpected stored alias, got %+v", rows)
		}
	}

}

func TestUpdateCPAAPIKeyAliasRejectsAnotherInstanceKey(t *testing.T) {
	db := openCPAAPIKeyAPITestDatabase(t)
	now := time.Date(2026, 8, 15, 1, 0, 0, 0, time.UTC)
	instanceA := "0198aa10-4d88-7a20-8f4e-8c8de4a9cb11"
	instanceB := "0198aa10-4d88-7a20-8f4e-8c8de4a9cb22"
	for _, instance := range []entities.CPAInstance{
		{ID: instanceA, DisplayName: "A", Enabled: true, CreatedAt: now, UpdatedAt: now},
		{ID: instanceB, DisplayName: "B", Enabled: true, CreatedAt: now, UpdatedAt: now},
	} {
		if err := db.Create(&instance).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := repository.SyncCPAAPIKeysForInstance(db, instanceA, []string{"sk-alpha123456"}, now); err != nil {
		t.Fatal(err)
	}
	if err := repository.SyncCPAAPIKeysForInstance(db, instanceB, []string{"sk-beta654321"}, now); err != nil {
		t.Fatal(err)
	}
	rowsB, err := repository.ListActiveCPAAPIKeysForInstance(db, instanceB)
	if err != nil || len(rowsB) != 1 {
		t.Fatalf("load instance B key: rows=%+v err=%v", rowsB, err)
	}
	router := keeperapi.NewRouter(nil, statusStub{}, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{CPAAPIKeys: service.NewCPAAPIKeyService(db)})

	resp := httptest.NewRecorder()
	req := httptest.NewRequest(
		http.MethodPatch,
		"/api/v1/usage/api-keys/"+strconv.FormatInt(rowsB[0].ID, 10)+"?instance_id="+instanceA,
		bytes.NewBufferString(`{"keyAlias":"wrong instance"}`),
	)
	req.Header.Set(requestIntentHeaderName, requestIntentHeaderValueFetch)
	req.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(resp, req)

	if resp.Code != http.StatusNotFound {
		t.Fatalf("expected status 404, got %d body=%s", resp.Code, resp.Body.String())
	}
	rowsB, err = repository.ListActiveCPAAPIKeysForInstance(db, instanceB)
	if err != nil || len(rowsB) != 1 || rowsB[0].KeyAlias != "" {
		t.Fatalf("expected instance B alias to stay unchanged: rows=%+v err=%v", rowsB, err)
	}
}

func TestUpdateCPAAPIKeyAliasRejectsInvalidInputAndDeletedRows(t *testing.T) {
	db := openAPITestDatabase(t)
	if err := repository.SyncCPAAPIKeys(db, []string{"sk-alpha123456"}, time.Date(2026, 5, 13, 10, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("seed API keys: %v", err)
	}
	if err := repository.SyncCPAAPIKeys(db, nil, time.Date(2026, 5, 13, 11, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("mark deleted: %v", err)
	}
	router := keeperapi.NewRouter(nil, nil, nil, nil, keeperapi.AuthConfig{}, nil, "", keeperapi.OptionalProviders{CPAAPIKeys: service.NewCPAAPIKeyService(db)})

	for _, tc := range []struct {
		name string
		path string
		body string
		want int
	}{
		{name: "invalid id", path: "/api/v1/usage/api-keys/not-an-int", body: `{"keyAlias":"ok"}`, want: http.StatusBadRequest},
		{name: "deleted id", path: "/api/v1/usage/api-keys/1", body: `{"keyAlias":"ok"}`, want: http.StatusNotFound},
		{name: "too long", path: "/api/v1/usage/api-keys/1", body: `{"keyAlias":"` + strings.Repeat("a", 129) + `"}`, want: http.StatusBadRequest},
		{name: "control char", path: "/api/v1/usage/api-keys/1", body: `{"keyAlias":"bad\u0001alias"}`, want: http.StatusBadRequest},
	} {
		resp := serveCredentialMutation(router, http.MethodPatch, tc.path, tc.body)
		if resp.Code != tc.want {
			t.Fatalf("%s: expected status %d, got %d body=%s", tc.name, tc.want, resp.Code, resp.Body.String())
		}
	}
}

func openCPAAPIKeyAPITestDatabase(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := repository.OpenDatabase(config.Config{SQLitePath: filepath.Join(t.TempDir(), "api-keys.db")})
	if err != nil {
		t.Fatalf("OpenDatabase returned error: %v", err)
	}
	t.Cleanup(func() {
		sqlDB, err := db.DB()
		if err == nil {
			_ = sqlDB.Close()
		}
	})
	return db
}
