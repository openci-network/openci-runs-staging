package quota

import (
	"context"
	"strings"
	"time"

	"cpa-usage-keeper/internal/repository"
	"cpa-usage-keeper/internal/entities"
	"cpa-usage-keeper/internal/repository/dto"
)

// GetSubscriptionQuotaAnalysis 复制已完成任务的套餐，供尚无持久化套餐的身份使用。
// 缓存只按账号当前身份（account_id）继续有效：账号被换成另一个账号后，同步会清掉持久化套餐，
// 此时沿用旧账号的套餐会让界面显示已不再属于该账号的订阅。
func (s *Service) GetSubscriptionQuotaAnalysis(ctx context.Context) (dto.SubscriptionQuotaAnalysis, error) {
	now := time.Now()
	cached := make(map[string]dto.SubscriptionQuotaCacheEntry)
	s.refreshMu.Lock()
	for authIndex, task := range s.refreshTasks {
		if task.Status != RefreshTaskStatusCompleted || task.Quota == nil || task.Quota.Subscription == nil {
			continue
		}
		providerForKey := task.Type
		if providerForKey == "" {
			providerForKey = task.Quota.Subscription.Provider
		}
		key := subscriptionQuotaKey(task.InstanceID, providerForKey, authIndex)
		// 同一 auth_index 的多轮缓存按刷新时间取最新一轮（任务按 auth_index 已去重，这里保留防御性比较）。
		entry := dto.SubscriptionQuotaCacheEntry{
			Subscription: *task.Quota.Subscription,
			Name:         task.Name,
			Type:         task.Type,
			AccountID:    strings.TrimSpace(task.Quota.Subscription.AccountID),
			RefreshedAt:  task.RefreshedAt,
		}
		if existing, ok := cached[key]; !ok || existing.RefreshedAt.Before(task.RefreshedAt) {
			cached[key] = entry
		}
	}
	s.refreshMu.Unlock()
	return repository.BuildSubscriptionQuotaAnalysis(ctx, s.db, now, cached)
}

// subscriptionQuotaKey 是实例 + 规范化 provider + auth_index 三元键，多实例下同名 auth_index 不再互相覆盖。
func subscriptionQuotaKey(instanceID, provider, authIndex string) string {
	return normalizeSubscriptionQuotaInstanceID(instanceID) + "\x00" + normalizeIdentityType(provider) + "\x00" + authIndex
}

// normalizeSubscriptionQuotaInstanceID 把未携带实例的旧任务归入默认实例，与行上的默认实例值一致。
func normalizeSubscriptionQuotaInstanceID(instanceID string) string {
	if instanceID == "" {
		return entities.LegacyCPAInstanceID
	}
	return instanceID
}
