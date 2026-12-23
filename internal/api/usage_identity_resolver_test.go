package api

import (
	"testing"

	"cpa-usage-keeper/internal/entities"
)

func TestDeletedUsageIdentityResolutionUsesInstance(t *testing.T) {
	resolver := newUsageIdentityResolverIncludingDeleted([]entities.UsageIdentity{
		{InstanceID: "instance-a", Identity: "shared", AuthType: entities.UsageIdentityAuthTypeCredential, Name: "A", IsDeleted: true},
		{InstanceID: "instance-b", Identity: "shared", AuthType: entities.UsageIdentityAuthTypeCredential, Name: "B", IsDeleted: true},
	})
	for _, tc := range []struct{ instance, want string }{{"instance-a", "A"}, {"instance-b", "B"}} {
		got, ok := resolver.resolveByInstanceAndAuthIndex(tc.instance, "shared")
		if !ok || got.DisplayName != tc.want || !got.IsDeleted {
			t.Fatalf("instance %s: got %+v, found %t, want deleted %s", tc.instance, got, ok, tc.want)
		}
	}
}
