package migration

import (
	"fmt"

	"cpa-usage-keeper/internal/entities"
	"gorm.io/gorm"
)

func addTieredCacheWritePricingMigration(tx *gorm.DB) error {
	model := &entities.ModelPriceSetting{}
	if !tx.Migrator().HasTable(model) {
		return nil
	}
	for _, column := range []struct{ name, field string }{
		{"cache_creation_long_price_per1_m", "CacheWriteLongPricePer1M"},
		{"cache_write_default_tier", "CacheWriteDefaultTier"},
	} {
		if !tx.Migrator().HasColumn(model, column.name) {
			if err := tx.Migrator().AddColumn(model, column.field); err != nil {
				return fmt.Errorf("add model_price_settings.%s: %w", column.name, err)
			}
		}
	}
	// Only enable tiering for existing Claude models that already carry a long cache-write price:
	// a short tier without one would make every 1h cache-write event unpriceable (cost unavailable).
	return tx.Model(model).Where("pricing_style = ? AND cache_write_default_tier IS NULL AND cache_creation_long_price_per1_m IS NOT NULL", entities.ModelPricingStyleClaude).
		UpdateColumn("cache_write_default_tier", entities.CacheWriteTierShort).Error
}
