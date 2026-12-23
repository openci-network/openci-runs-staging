package repository

import (
	"context"
	"errors"
	"fmt"
	"time"

	"cpa-usage-keeper/internal/entities"
	"cpa-usage-keeper/internal/timeutil"
	"gorm.io/gorm"
)

// ErrUsageIdentitySubscriptionBillingConflict 表示条件写时到期时间已被其他请求改动。
var ErrUsageIdentitySubscriptionBillingConflict = errors.New("usage identity subscription billing changed")

// UsageIdentitySubscriptionBillingColumns 是 subscription_billing_* 七列的完整取值。
type UsageIdentitySubscriptionBillingColumns struct {
	AutoRenew     bool
	Interval      string
	IntervalCount int
	AnchorDay     int
	PeriodEnd     time.Time
	LastRenewedAt *time.Time
	LastRenewedBy *string
}

// SetUsageIdentitySubscriptionBilling 整体写入订阅计费信息；expectedPeriodEnd 为当前到期时间时条件写入。
func SetUsageIdentitySubscriptionBilling(ctx context.Context, db *gorm.DB, id int64, values *UsageIdentitySubscriptionBillingColumns, expectedPeriodEnd *time.Time) error {
	return setSubscriptionBillingColumn(ctx, db, id, values, subscriptionBillingExpectation{kind: subscriptionBillingExpectPeriodEnd, periodEnd: expectedPeriodEnd})
}

// SetUsageIdentitySubscriptionBillingIfUnset 只在当前未设置订阅（到期时间为空）时首次写入。
func SetUsageIdentitySubscriptionBillingIfUnset(ctx context.Context, db *gorm.DB, id int64, values *UsageIdentitySubscriptionBillingColumns) error {
	return setSubscriptionBillingColumn(ctx, db, id, values, subscriptionBillingExpectation{kind: subscriptionBillingExpectUnset})
}

// ClearUsageIdentitySubscriptionBilling 条件清空订阅计费信息；expected 表示编辑框打开时看到的状态。
func ClearUsageIdentitySubscriptionBilling(ctx context.Context, db *gorm.DB, id int64, expected SubscriptionBillingExpectation) error {
	return setSubscriptionBillingColumn(ctx, db, id, nil, expected)
}

// ExpectSubscriptionBillingAny 不带条件写入，仅在目标行不存在时返回未找到。
func ExpectSubscriptionBillingAny() SubscriptionBillingExpectation {
	return SubscriptionBillingExpectation{}
}

type subscriptionBillingExpectationKind int

const (
	subscriptionBillingExpectAny subscriptionBillingExpectationKind = iota
	subscriptionBillingExpectPeriodEnd
	subscriptionBillingExpectUnset
)

type subscriptionBillingExpectation = SubscriptionBillingExpectation

// SubscriptionBillingExpectation 表示写入/清空前对当前订阅状态的乐观锁条件。
type SubscriptionBillingExpectation struct {
	kind      subscriptionBillingExpectationKind
	periodEnd *time.Time
}

// ExpectSubscriptionBillingPeriodEnd 按到期时间条件写。
func ExpectSubscriptionBillingPeriodEnd(periodEnd time.Time) SubscriptionBillingExpectation {
	return SubscriptionBillingExpectation{periodEnd: &periodEnd}
}

// ExpectSubscriptionBillingUnset 表示当前必须未设置订阅。
func ExpectSubscriptionBillingUnset() SubscriptionBillingExpectation {
	return SubscriptionBillingExpectation{kind: subscriptionBillingExpectUnset}
}

// setSubscriptionBillingColumn 是写入/清空订阅列的唯一实现：按 expectation 条件更新，行数不对时映射为冲突或未找到。
func setSubscriptionBillingColumn(ctx context.Context, db *gorm.DB, id int64, values *UsageIdentitySubscriptionBillingColumns, expectation subscriptionBillingExpectation) error {
	if db == nil {
		return fmt.Errorf("database is nil")
	}
	fields := map[string]any{
		"subscription_billing_auto_renew":      nil,
		"subscription_billing_interval":        nil,
		"subscription_billing_interval_count":  nil,
		"subscription_billing_anchor_day":      nil,
		"subscription_billing_period_end":      nil,
		"subscription_billing_last_renewed_at": nil,
		"subscription_billing_last_renewed_by": nil,
	}
	if values != nil {
		// map 更新不会经过字段 serializer，时间列按各自的存储格式手动编码。
		fields["subscription_billing_auto_renew"] = values.AutoRenew
		fields["subscription_billing_interval"] = values.Interval
		fields["subscription_billing_interval_count"] = values.IntervalCount
		fields["subscription_billing_anchor_day"] = values.AnchorDay
		fields["subscription_billing_period_end"] = timeutil.FormatSortableStorageTime(values.PeriodEnd)
		fields["subscription_billing_last_renewed_at"] = formatStorageTimePtr(values.LastRenewedAt)
		fields["subscription_billing_last_renewed_by"] = values.LastRenewedBy
	}
	query := db.WithContext(ctx).
		Model(&entities.UsageIdentity{}).
		Where("id = ? AND auth_type = ? AND is_deleted = ?", id, entities.UsageIdentityAuthTypeCredential, false)
	switch expectation.kind {
	case subscriptionBillingExpectPeriodEnd:
		if expectation.periodEnd != nil {
			query = query.Where("subscription_billing_period_end = ?", timeutil.FormatSortableStorageTime(*expectation.periodEnd))
		}
	case subscriptionBillingExpectUnset:
		query = query.Where("subscription_billing_period_end IS NULL")
	}
	result := query.UpdateColumns(fields)
	if result.Error != nil {
		return fmt.Errorf("update usage identity subscription billing: %w", result.Error)
	}
	if result.RowsAffected == 0 {
		if expectation.kind == subscriptionBillingExpectPeriodEnd && expectation.periodEnd != nil {
			return ErrUsageIdentitySubscriptionBillingConflict
		}
		if expectation.kind == subscriptionBillingExpectUnset && rowsAffectedEligibleIdentityRow(ctx, db, id) {
			return ErrUsageIdentitySubscriptionBillingConflict
		}
		// 目标行不存在（或不是 credential）时没有可冲突的状态，按未找到处理。
		return gorm.ErrRecordNotFound
	}
	return nil
}

// rowsAffectedEligibleIdentityRow 判断目标仍是可编辑的认证文件身份（行存在但到期时间已非空）。
func rowsAffectedEligibleIdentityRow(ctx context.Context, db *gorm.DB, id int64) bool {
	var exists int64
	err := db.WithContext(ctx).Model(&entities.UsageIdentity{}).
		Where("id = ? AND auth_type = ? AND is_deleted = ?", id, entities.UsageIdentityAuthTypeCredential, false).
		Count(&exists).Error
	return err == nil && exists > 0
}

// ListDueAutoRenewSubscriptionBillings 读取到期时间已到 now 的自动续订认证文件，供读取前顺延。
func ListDueAutoRenewSubscriptionBillings(ctx context.Context, db *gorm.DB, now time.Time) ([]entities.UsageIdentity, error) {
	if db == nil {
		return nil, fmt.Errorf("database is nil")
	}
	var identities []entities.UsageIdentity
	// 到期列是固定宽度 UTC 文本，与同格式的 now 直接按 TEXT 比较即可得到 instant 顺序。
	if err := db.WithContext(ctx).
		Select(usageIdentityReadColumns).
		Where("auth_type = ? AND is_deleted = ? AND subscription_billing_auto_renew = ? AND subscription_billing_period_end <= ?",
			entities.UsageIdentityAuthTypeCredential, false, true, timeutil.FormatSortableStorageTime(now)).
		Order("id ASC").
		Find(&identities).Error; err != nil {
		return nil, fmt.Errorf("list due auto-renew subscription billings: %w", err)
	}
	return identities, nil
}
