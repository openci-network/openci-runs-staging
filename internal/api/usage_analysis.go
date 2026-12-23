package api

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"cpa-usage-keeper/internal/entities"
	"cpa-usage-keeper/internal/helper"
	repositorydto "cpa-usage-keeper/internal/repository/dto"
	"cpa-usage-keeper/internal/service"
	servicedto "cpa-usage-keeper/internal/service/dto"
	"cpa-usage-keeper/internal/timeutil"
	"github.com/gin-gonic/gin"
)

type analysisResponse struct {
	Granularity            string                    `json:"granularity"`
	Timezone               string                    `json:"timezone"`
	RangeStart             *time.Time                `json:"range_start,omitempty"`
	RangeEnd               *time.Time                `json:"range_end,omitempty"`
	TokenUsage             []analysisTokenUsage      `json:"token_usage"`
	ModelSpeed             analysisModelSpeed        `json:"model_speed"`
	ModelUsage             analysisModelUsage        `json:"model_usage"`
	APIKeyComposition      []analysisCompositionItem `json:"api_key_composition"`
	ModelComposition       []analysisCompositionItem `json:"model_composition"`
	CredentialsComposition []analysisCompositionItem `json:"credentials_composition"`
	AIProviderComposition  []analysisCompositionItem `json:"ai_provider_composition"`
	ProviderComposition    []analysisCompositionItem `json:"provider_composition"`
	Heatmap                analysisHeatmap           `json:"heatmap"`
	CostSummary            analysisCostSummary       `json:"cost_summary"`
	ModelEfficiency        []analysisModelEfficiency `json:"model_efficiency"`
}

type analysisTokenUsage struct {
	Bucket              time.Time `json:"bucket"`
	InputTokens         int64     `json:"input_tokens"`
	OutputTokens        int64     `json:"output_tokens"`
	CacheReadTokens     int64     `json:"cache_read_tokens"`
	CacheCreationTokens int64     `json:"cache_creation_tokens"`
	ReasoningTokens     int64     `json:"reasoning_tokens"`
	TotalTokens         int64     `json:"total_tokens"`
	Requests            int64     `json:"requests"`
	CostUSD             float64   `json:"cost_usd"`
	CostAvailable       bool      `json:"cost_available"`
}

type analysisModelUsage struct {
	Buckets []time.Time                `json:"buckets"`
	Series  []analysisModelUsageSeries `json:"series"`
}

type analysisModelUsageSeries struct {
	Model       string  `json:"model"`
	TotalTokens []int64 `json:"total_tokens"`
	Requests    []int64 `json:"requests"`
}

type analysisModelSpeed struct {
	RangeStart *time.Time                 `json:"range_start,omitempty"`
	RangeEnd   *time.Time                 `json:"range_end,omitempty"`
	Buckets    []analysisModelSpeedBucket `json:"buckets"`
	Series     []analysisModelSpeedSeries `json:"series"`
}

type analysisModelSpeedBucket struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

type analysisModelSpeedSample struct {
	SpeedTPSSum      float64  `json:"speed_tps_sum"`
	SpeedSampleCount int64    `json:"speed_sample_count"`
	MeanTPS          *float64 `json:"mean_tps"`
}

type analysisModelSpeedSeries struct {
	Model            string                     `json:"model"`
	TotalTokens      int64                      `json:"total_tokens"`
	SpeedSampleCount int64                      `json:"speed_sample_count"`
	Samples          []analysisModelSpeedSample `json:"samples"`
}

type analysisCompositionItem struct {
	InstanceID          string  `json:"instance_id,omitempty"`
	Key                 string  `json:"key"`
	Label               string  `json:"label"`
	TotalTokens         int64   `json:"total_tokens"`
	Requests            int64   `json:"requests"`
	Percent             float64 `json:"percent"`
	InputTokens         int64   `json:"input_tokens"`
	OutputTokens        int64   `json:"output_tokens"`
	CacheReadTokens     int64   `json:"cache_read_tokens"`
	CacheCreationTokens int64   `json:"cache_creation_tokens"`
	ReasoningTokens     int64   `json:"reasoning_tokens"`
	CostUSD             float64 `json:"cost_usd"`
	CostAvailable       bool    `json:"cost_available"`
}

type analysisHeatmap struct {
	APIKeys      []string              `json:"api_keys"`
	APIKeyLabels map[string]string     `json:"api_key_labels"`
	Models       []string              `json:"models"`
	Cells        []analysisHeatmapCell `json:"cells"`
}

type analysisHeatmapCell struct {
	InstanceID          string  `json:"instance_id,omitempty"`
	APIKey              string  `json:"api_key"`
	Model               string  `json:"model"`
	InputTokens         int64   `json:"input_tokens"`
	OutputTokens        int64   `json:"output_tokens"`
	CacheReadTokens     int64   `json:"cache_read_tokens"`
	CacheCreationTokens int64   `json:"cache_creation_tokens"`
	ReasoningTokens     int64   `json:"reasoning_tokens"`
	TotalTokens         int64   `json:"total_tokens"`
	Requests            int64   `json:"requests"`
	CostUSD             float64 `json:"cost_usd"`
	CostAvailable       bool    `json:"cost_available"`
	Intensity           float64 `json:"intensity"`
}

// analysisCostSummary 仅传递已存总费用及可用性；Token 分项在原图表字段中继续提供。
type analysisCostSummary struct {
	TotalCostUSD  float64 `json:"total_cost_usd"`
	CostAvailable bool    `json:"cost_available"`
}

type analysisModelEfficiency struct {
	Model                  string  `json:"model"`
	Requests               int64   `json:"requests"`
	InputTokens            int64   `json:"input_tokens"`
	OutputTokens           int64   `json:"output_tokens"`
	CacheReadTokens        int64   `json:"cache_read_tokens"`
	CacheCreationTokens    int64   `json:"cache_creation_tokens"`
	ReasoningTokens        int64   `json:"reasoning_tokens"`
	TotalTokens            int64   `json:"total_tokens"`
	CostUSD                float64 `json:"cost_usd"`
	CostAvailable          bool    `json:"cost_available"`
	CostPerRequestUSD      float64 `json:"cost_per_request_usd"`
	OutputTokensPerRequest float64 `json:"output_tokens_per_request"`
	CacheReadRate          float64 `json:"cache_read_rate"`
}

type analysisLatencyPoint struct {
	TTFTMS    int64 `json:"ttft_ms"`
	LatencyMS int64 `json:"latency_ms"`
}

type analysisLatencyDensityCell struct {
	TTFTMinMS    int64   `json:"ttft_min_ms"`
	TTFTMaxMS    int64   `json:"ttft_max_ms"`
	LatencyMinMS int64   `json:"latency_min_ms"`
	LatencyMaxMS int64   `json:"latency_max_ms"`
	Count        int64   `json:"count"`
	Intensity    float64 `json:"intensity"`
}

type analysisLatencyDiagnostics struct {
	Supported         bool                         `json:"supported"`
	UnsupportedReason string                       `json:"unsupported_reason,omitempty"`
	Points            []analysisLatencyPoint       `json:"points"`
	Density           []analysisLatencyDensityCell `json:"density"`
	TotalPoints       int64                        `json:"total_points"`
	Sampled           bool                         `json:"sampled"`
	P95TTFTMS         int64                        `json:"p95_ttft_ms"`
	P95LatencyMS      int64                        `json:"p95_latency_ms"`
	MaxTTFTMS         int64                        `json:"max_ttft_ms"`
	MaxLatencyMS      int64                        `json:"max_latency_ms"`
}

type analysisAPIKeyInfo struct {
	ID         string
	InstanceID string
	Label      string
	MaskedKey  string
	Alias      string
	// Name is the operator-facing key name (alias first, else the masked key). A key that is not
	// registered on its own instance resolves to the main instance registration carrying the same name.
	Name string
}

type SubscriptionQuotaAnalysisProvider interface {
	GetSubscriptionQuotaAnalysis(context.Context) (repositorydto.SubscriptionQuotaAnalysis, error)
}

func registerUsageAnalysisRoute(router gin.IRoutes, usageProvider service.UsageProvider, cpaAPIKeyProvider service.CPAAPIKeyProvider, subscriptionQuotaProvider SubscriptionQuotaAnalysisProvider) {
	router.GET("/usage/analysis/subscription-quotas", func(c *gin.Context) {
		setNoStoreHeaders(c)
		if subscriptionQuotaProvider == nil {
			c.JSON(http.StatusOK, repositorydto.SubscriptionQuotaAnalysis{
				GeneratedAt: timeutil.NormalizeStorageTime(time.Now()), Timezone: time.Local.String(), Items: []repositorydto.SubscriptionQuotaAccount{},
			})
			return
		}

		result, err := subscriptionQuotaProvider.GetSubscriptionQuotaAnalysis(c.Request.Context())
		if err != nil {
			writeInternalError(c, "get subscription quota analysis failed", err)
			return
		}
		c.JSON(http.StatusOK, result)
	})

	router.GET("/usage/analysis", func(c *gin.Context) {
		setNoStoreHeaders(c)
		if usageProvider == nil {
			c.JSON(http.StatusOK, emptyAnalysisResponse())
			return
		}

		filter, err := parseUsageAnalysisTimeFilterQuery(c.Request, timeutil.NormalizeStorageTime(time.Now()))
		if err != nil {
			writeUsageFilterParseError(c, err)
			return
		}

		analysis, err := usageProvider.GetAnalysis(c.Request.Context(), filter)
		if err != nil {
			writeInternalError(c, "get analysis failed", err)
			return
		}
		apiKeyInfos, err := loadCPAAPIKeyInfos(c, cpaAPIKeyProvider)
		if err != nil {
			return
		}

		c.JSON(http.StatusOK, buildAnalysisPayload(analysis, apiKeyInfos))
	})

	router.GET("/usage/analysis/latency", func(c *gin.Context) {
		setNoStoreHeaders(c)
		if usageProvider == nil {
			c.JSON(http.StatusOK, emptyAnalysisLatencyDiagnosticsResponse())
			return
		}

		filter, err := parseUsageAnalysisTimeFilterQuery(c.Request, timeutil.NormalizeStorageTime(time.Now()))
		if err != nil {
			writeUsageFilterParseError(c, err)
			return
		}

		latency, err := usageProvider.GetAnalysisLatency(c.Request.Context(), filter)
		if err != nil {
			writeInternalError(c, "get analysis latency failed", err)
			return
		}
		if latency == nil {
			c.JSON(http.StatusOK, emptyAnalysisLatencyDiagnosticsResponse())
			return
		}
		c.JSON(http.StatusOK, buildAnalysisLatencyDiagnosticsPayload(*latency))
	})
}

func registerKeyUsageAnalysisRoute(router gin.IRoutes, usageProvider service.UsageProvider) {
	router.GET("/key-analysis", func(c *gin.Context) {
		session, apiKey, ok := activeAPIKeyViewerContext(c)
		if !ok {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "authentication required"})
			return
		}
		if usageProvider == nil {
			c.JSON(http.StatusOK, emptyAnalysisResponse())
			return
		}
		filter, err := parseKeyUsageAnalysisTimeFilterQuery(c.Request, timeutil.NormalizeStorageTime(time.Now()))
		if err != nil {
			writeUsageFilterParseError(c, err)
			return
		}
		// Viewer 的数据范围只由 session 决定，客户端 api_key_id 不参与解析或过滤。
		filter.APIKeyID = strconv.FormatInt(session.CPAAPIKeyID, 10)
		analysis, err := usageProvider.GetAnalysis(c.Request.Context(), filter)
		if err != nil {
			writeInternalError(c, "get key analysis failed", err)
			return
		}
		viewerInfo := analysisAPIKeyInfo{ID: strconv.FormatInt(apiKey.ID, 10), Label: helper.CPAAPIKeyDisplayName(apiKey)}
		// fork: analysis rows carry instance_id, so register the instance-scoped lookup key as well.
		apiKeyInfos := map[string]analysisAPIKeyInfo{
			apiKey.APIKey: viewerInfo,
			apiKeyInfoLookupKey(apiKey.InstanceID, apiKey.APIKey): viewerInfo,
		}
		payload := buildAnalysisPayload(analysis, apiKeyInfos)
		// 来源身份属于管理员视图；Viewer JSON 在服务端直接清空，避免仅靠 UI 隐藏。
		payload.CredentialsComposition = []analysisCompositionItem{}
		payload.AIProviderComposition = []analysisCompositionItem{}
		payload.ProviderComposition = []analysisCompositionItem{}
		c.JSON(http.StatusOK, payload)
	})

	router.GET("/key-analysis/latency", func(c *gin.Context) {
		session, _, ok := activeAPIKeyViewerContext(c)
		if !ok {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "authentication required"})
			return
		}
		if usageProvider == nil {
			c.JSON(http.StatusOK, emptyAnalysisLatencyDiagnosticsResponse())
			return
		}
		filter, err := parseKeyUsageAnalysisTimeFilterQuery(c.Request, timeutil.NormalizeStorageTime(time.Now()))
		if err != nil {
			writeUsageFilterParseError(c, err)
			return
		}
		filter.APIKeyID = strconv.FormatInt(session.CPAAPIKeyID, 10)
		latency, err := usageProvider.GetAnalysisLatency(c.Request.Context(), filter)
		if err != nil {
			writeInternalError(c, "get key analysis latency failed", err)
			return
		}
		if latency == nil {
			c.JSON(http.StatusOK, emptyAnalysisLatencyDiagnosticsResponse())
			return
		}
		c.JSON(http.StatusOK, buildAnalysisLatencyDiagnosticsPayload(*latency))
	})
}

// emptyAnalysisResponse 保持无数据时总费用为零且可用，返回稳定的图表空数组。
func emptyAnalysisResponse() analysisResponse {
	return analysisResponse{
		Granularity:            string(servicedto.AnalysisGranularityHourly),
		Timezone:               time.Local.String(),
		TokenUsage:             []analysisTokenUsage{},
		ModelSpeed:             buildAnalysisModelSpeedPayload(servicedto.AnalysisModelSpeed{}),
		ModelUsage:             analysisModelUsage{Buckets: []time.Time{}, Series: []analysisModelUsageSeries{}},
		APIKeyComposition:      []analysisCompositionItem{},
		ModelComposition:       []analysisCompositionItem{},
		CredentialsComposition: []analysisCompositionItem{},
		AIProviderComposition:  []analysisCompositionItem{},
		ProviderComposition:    []analysisCompositionItem{},
		Heatmap:                analysisHeatmap{APIKeys: []string{}, APIKeyLabels: map[string]string{}, Models: []string{}, Cells: []analysisHeatmapCell{}},
		CostSummary:            analysisCostSummary{CostAvailable: true},
		ModelEfficiency:        []analysisModelEfficiency{},
	}
}

func emptyAnalysisLatencyDiagnosticsResponse() analysisLatencyDiagnostics {
	return analysisLatencyDiagnostics{Supported: true, Points: []analysisLatencyPoint{}, Density: []analysisLatencyDensityCell{}}
}

func loadCPAAPIKeyInfos(c *gin.Context, provider service.CPAAPIKeyProvider) (map[string]analysisAPIKeyInfo, error) {
	if provider == nil {
		return map[string]analysisAPIKeyInfo{}, nil
	}
	rows, err := listRequestCPAAPIKeyRows(c, provider)
	if err != nil {
		writeInternalError(c, "list api key options failed", err)
		return nil, err
	}
	return buildCPAAPIKeyInfos(rows), nil
}

// listRequestCPAAPIKeyRows 按请求的实例选择读取 API Key 行，供 HTTP 列表与实时流共用。
func listRequestCPAAPIKeyRows(c *gin.Context, provider service.CPAAPIKeyProvider) ([]entities.CPAAPIKey, error) {
	rows, err := provider.ListCPAAPIKeys(contextWithRequestInstanceFilter(c.Request.Context(), c))
	if err != nil {
		return nil, err
	}
	if historical, ok := provider.(interface {
		ListCPAAPIKeysForInstance(context.Context, string) ([]entities.CPAAPIKey, error)
	}); ok {
		selection := instanceFilterFromGin(c)
		return historical.ListCPAAPIKeysForInstance(c.Request.Context(), selection.InstanceID)
	}
	return rows, nil
}

func buildCPAAPIKeyInfos(rows []entities.CPAAPIKey) map[string]analysisAPIKeyInfo {
	infos := make(map[string]analysisAPIKeyInfo, len(rows)*2)
	uniqueByFingerprint := make(map[string]analysisAPIKeyInfo, len(rows))
	ambiguousFingerprints := make(map[string]struct{})
	for _, row := range rows {
		fingerprint := strings.TrimSpace(row.APIKey)
		label := fingerprint
		if !row.IsDeleted {
			label = helper.CPAAPIKeyDisplayName(row)
		}
		info := analysisAPIKeyInfo{
			ID:         strconv.FormatInt(row.ID, 10),
			InstanceID: row.InstanceID,
			Label:      label,
			MaskedKey:  helper.CPAAPIKeyMaskedDisplayKey(row),
			Alias:      strings.TrimSpace(row.KeyAlias),
			Name:       analysisAPIKeyRegistrationName(row),
		}
		infos[apiKeyInfoLookupKey(row.InstanceID, fingerprint)] = info
		// A deleted registration keeps its usage history but must not capture keys of other instances by name.
		if !row.IsDeleted && info.Name != "" && row.InstanceID == entities.LegacyCPAInstanceID {
			if _, duplicate := infos[apiKeyNameLookupKey(info.Name)]; !duplicate {
				infos[apiKeyNameLookupKey(info.Name)] = info
			}
		}
		if _, duplicate := uniqueByFingerprint[fingerprint]; duplicate {
			delete(uniqueByFingerprint, fingerprint)
			ambiguousFingerprints[fingerprint] = struct{}{}
			continue
		}
		if _, duplicate := ambiguousFingerprints[fingerprint]; duplicate {
			continue
		}
		uniqueByFingerprint[fingerprint] = info
	}
	for fingerprint, info := range uniqueByFingerprint {
		infos[fingerprint] = info
	}
	return infos
}

func apiKeyInfoLookupKey(instanceID, fingerprint string) string {
	return strings.TrimSpace(instanceID) + "\x00" + strings.TrimSpace(fingerprint)
}

// apiKeyNameLookupKey namespaces the name index so it can never collide with an instance/fingerprint entry.
func apiKeyNameLookupKey(name string) string {
	return "\x01name\x00" + strings.TrimSpace(name)
}

// analysisAPIKeyRegistrationName returns the name an operator sees for a registration, or "" when the
// row carries no usable name (deleted rows keep a raw fingerprint as their label).
func analysisAPIKeyRegistrationName(row entities.CPAAPIKey) string {
	if row.IsDeleted {
		return ""
	}
	name := strings.TrimSpace(helper.CPAAPIKeyDisplayName(row))
	if name == "" || name == "unknown" {
		return ""
	}
	return name
}

// buildAnalysisPayload 透传已存总费用与可用性，保留原 Token、身份和 Key 脱敏响应合同。
func buildAnalysisPayload(snapshot *servicedto.AnalysisSnapshot, apiKeyInfos map[string]analysisAPIKeyInfo) analysisResponse {
	if snapshot == nil {
		return emptyAnalysisResponse()
	}
	tokenUsage := make([]analysisTokenUsage, 0, len(snapshot.TokenUsage))
	for _, bucket := range snapshot.TokenUsage {
		tokenUsage = append(tokenUsage, analysisTokenUsage{
			Bucket:              bucket.Bucket,
			InputTokens:         bucket.InputTokens,
			OutputTokens:        bucket.OutputTokens,
			CacheReadTokens:     bucket.CacheReadTokens,
			CacheCreationTokens: bucket.CacheCreationTokens,
			ReasoningTokens:     bucket.ReasoningTokens,
			TotalTokens:         bucket.TotalTokens,
			Requests:            bucket.Requests,
			CostUSD:             bucket.CostUSD,
			CostAvailable:       bucket.CostAvailable,
		})
	}
	apiComposition := buildAnalysisCompositionPayload(snapshot.APIKeyComposition, apiKeyInfos)
	modelComposition := buildAnalysisCompositionPayload(snapshot.ModelComposition, nil)
	credentialsComposition := buildAnalysisCompositionPayload(snapshot.CredentialsComposition, nil)
	aiProviderComposition := buildAnalysisCompositionPayload(snapshot.AIProviderComposition, nil)
	return analysisResponse{
		Granularity:            string(snapshot.Granularity),
		Timezone:               time.Local.String(),
		RangeStart:             snapshot.RangeStart,
		RangeEnd:               snapshot.RangeEnd,
		TokenUsage:             tokenUsage,
		ModelSpeed:             buildAnalysisModelSpeedPayload(snapshot.ModelSpeed),
		ModelUsage:             buildAnalysisModelUsagePayload(snapshot.TokenUsage, snapshot.ModelUsage),
		APIKeyComposition:      apiComposition,
		ModelComposition:       modelComposition,
		CredentialsComposition: credentialsComposition,
		AIProviderComposition:  aiProviderComposition,
		ProviderComposition:    buildAnalysisCompositionPayload(snapshot.ProviderComposition, nil),
		Heatmap:                buildAnalysisHeatmapPayload(snapshot.Heatmap, apiKeyInfos),
		CostSummary: analysisCostSummary{
			TotalCostUSD:  snapshot.CostSummary.TotalCostUSD,
			CostAvailable: snapshot.CostSummary.CostAvailable,
		},
		ModelEfficiency: buildAnalysisModelEfficiencyPayload(snapshot.ModelEfficiency),
	}
}

func buildAnalysisModelUsagePayload(tokenUsage []servicedto.AnalysisTokenUsageBucket, rows []servicedto.AnalysisModelUsage) analysisModelUsage {
	buckets := make([]time.Time, 0, len(tokenUsage))
	bucketIndexes := make(map[int64]int, len(tokenUsage))
	for index, bucket := range tokenUsage {
		buckets = append(buckets, bucket.Bucket)
		bucketIndexes[bucket.Bucket.UnixNano()] = index
	}

	seriesByModel := make(map[string]*analysisModelUsageSeries)
	totalsByModel := make(map[string]int64)
	for _, row := range rows {
		bucketIndex, ok := bucketIndexes[row.Bucket.UnixNano()]
		if !ok {
			continue
		}
		series := seriesByModel[row.Model]
		if series == nil {
			series = &analysisModelUsageSeries{
				Model:       row.Model,
				TotalTokens: make([]int64, len(buckets)),
				Requests:    make([]int64, len(buckets)),
			}
			seriesByModel[row.Model] = series
		}
		series.TotalTokens[bucketIndex] += row.TotalTokens
		series.Requests[bucketIndex] += row.Requests
		totalsByModel[row.Model] += row.TotalTokens
	}

	series := make([]analysisModelUsageSeries, 0, len(seriesByModel))
	for _, item := range seriesByModel {
		series = append(series, *item)
	}
	sort.Slice(series, func(i, j int) bool {
		if totalsByModel[series[i].Model] == totalsByModel[series[j].Model] {
			return series[i].Model < series[j].Model
		}
		return totalsByModel[series[i].Model] > totalsByModel[series[j].Model]
	})
	return analysisModelUsage{Buckets: buckets, Series: series}
}

func buildAnalysisLatencyDiagnosticsPayload(diagnostics servicedto.AnalysisLatencyDiagnostics) analysisLatencyDiagnostics {
	points := make([]analysisLatencyPoint, 0, len(diagnostics.Points))
	for _, point := range diagnostics.Points {
		points = append(points, analysisLatencyPoint{
			TTFTMS:    point.TTFTMS,
			LatencyMS: point.LatencyMS,
		})
	}
	density := make([]analysisLatencyDensityCell, 0, len(diagnostics.Density))
	for _, cell := range diagnostics.Density {
		density = append(density, analysisLatencyDensityCell{
			TTFTMinMS:    cell.TTFTMinMS,
			TTFTMaxMS:    cell.TTFTMaxMS,
			LatencyMinMS: cell.LatencyMinMS,
			LatencyMaxMS: cell.LatencyMaxMS,
			Count:        cell.Count,
			Intensity:    cell.Intensity,
		})
	}
	return analysisLatencyDiagnostics{
		Supported:         diagnostics.UnsupportedReason == "",
		UnsupportedReason: diagnostics.UnsupportedReason,
		Points:            points,
		Density:           density,
		TotalPoints:       diagnostics.TotalPoints,
		Sampled:           diagnostics.Sampled,
		P95TTFTMS:         diagnostics.P95TTFTMS,
		P95LatencyMS:      diagnostics.P95LatencyMS,
		MaxTTFTMS:         diagnostics.MaxTTFTMS,
		MaxLatencyMS:      diagnostics.MaxLatencyMS,
	}
}

func buildAnalysisCompositionPayload(items []servicedto.AnalysisCompositionItem, apiKeyInfos map[string]analysisAPIKeyInfo) []analysisCompositionItem {
	total := int64(0)
	for _, item := range items {
		total += item.TotalTokens
	}
	payload := make([]analysisCompositionItem, 0, len(items))
	mergedIndex := map[string]int{}
	merged := false
	for _, item := range items {
		key := helper.RedactSensitiveValue(item.Key)
		label := item.Key
		if apiKeyInfos != nil {
			key, label = analysisAPIKeyIdentityForInstance(item.InstanceID, item.Key, apiKeyInfos)
		} else if item.Label != "" {
			label = item.Label
		}
		if apiKeyInfos != nil {
			if index, duplicate := mergedIndex[key]; duplicate {
				mergeAnalysisCompositionItem(&payload[index], item)
				merged = true
				continue
			}
			mergedIndex[key] = len(payload)
		}
		payload = append(payload, analysisCompositionItem{
			InstanceID:          item.InstanceID,
			Key:                 key,
			Label:               label,
			TotalTokens:         item.TotalTokens,
			Requests:            item.Requests,
			InputTokens:         item.InputTokens,
			OutputTokens:        item.OutputTokens,
			CacheReadTokens:     item.CacheReadTokens,
			CacheCreationTokens: item.CacheCreationTokens,
			ReasoningTokens:     item.ReasoningTokens,
			CostUSD:             item.CostUSD,
			CostAvailable:       item.CostAvailable,
		})
	}
	for index := range payload {
		if total > 0 {
			payload[index].Percent = (float64(payload[index].TotalTokens) / float64(total)) * 100
		}
	}
	if merged {
		sort.SliceStable(payload, func(i, j int) bool {
			if payload[i].TotalTokens == payload[j].TotalTokens {
				return payload[i].Key < payload[j].Key
			}
			return payload[i].TotalTokens > payload[j].TotalTokens
		})
	}
	return payload
}

func mergeAnalysisCompositionItem(target *analysisCompositionItem, item servicedto.AnalysisCompositionItem) {
	if target.InstanceID != item.InstanceID {
		target.InstanceID = ""
	}
	target.TotalTokens += item.TotalTokens
	target.Requests += item.Requests
	target.InputTokens += item.InputTokens
	target.OutputTokens += item.OutputTokens
	target.CacheReadTokens += item.CacheReadTokens
	target.CacheCreationTokens += item.CacheCreationTokens
	target.ReasoningTokens += item.ReasoningTokens
	target.CostUSD += item.CostUSD
	target.CostAvailable = target.CostAvailable && item.CostAvailable
}

// analysisAPIKeyIdentityForInstance returns the response key and label for an API group key. Analysis counts every
// group key (as Overview does), so a key missing from cpa_api_keys is masked the same way Overview realtime masks it.
// A key unregistered on its own instance resolves to the main instance's registration when the same key exists there,
// so the same key from different instances shares one identity.
func analysisAPIKeyIdentityForInstance(instanceID, apiKey string, apiKeyInfos map[string]analysisAPIKeyInfo) (string, string) {
	if instanceID == "" || apiKeyInfoExists(apiKeyInfos, instanceID, apiKey) {
		return analysisAPIKeyResponseKeyForInstance(instanceID, apiKey, apiKeyInfos), analysisAPIKeyLabelForInstance(instanceID, apiKey, apiKeyInfos)
	}
	if apiKeyInfoExists(apiKeyInfos, entities.LegacyCPAInstanceID, apiKey) {
		return analysisAPIKeyResponseKeyForInstance(entities.LegacyCPAInstanceID, apiKey, apiKeyInfos), analysisAPIKeyLabelForInstance(entities.LegacyCPAInstanceID, apiKey, apiKeyInfos)
	}
	// A key named like a main instance registration belongs to that registration, even when the raw key
	// differs, so one key name shows as one row instead of one row per instance.
	if info, ok := apiKeyInfos[apiKeyNameLookupKey(apiKey)]; ok {
		if info.ID != "" {
			return info.ID, info.Label
		}
		return helper.RedactSensitiveValue(info.Label), info.Label
	}
	label := strings.TrimSpace(apiKey)
	if len(label) > 6 {
		label = "sk-*********" + label[len(label)-6:]
	}
	return fmt.Sprintf("legacy:%x", sha256.Sum256([]byte(apiKey))), label
}

func analysisAPIKeyResponseKeyForInstance(instanceID, apiKey string, apiKeyInfos map[string]analysisAPIKeyInfo) string {
	if info, ok := apiKeyInfos[apiKeyInfoLookupKey(instanceID, apiKey)]; ok && info.ID != "" {
		return info.ID
	}
	if instanceID == "" {
		return analysisAPIKeyResponseKey(apiKey, apiKeyInfos)
	}
	return strings.TrimSpace(apiKey)
}

func analysisAPIKeyResponseKey(apiKey string, apiKeyInfos map[string]analysisAPIKeyInfo) string {
	// Analysis uses the CPA API Key id when metadata is available and otherwise
	// falls back to the unified masked identity so raw keys never reach the client.
	if info, ok := apiKeyInfos[apiKey]; ok && info.ID != "" {
		return info.ID
	}
	return helper.RedactSensitiveValue(apiKey)
}

func analysisAPIKeyLabelForInstance(instanceID, apiKey string, apiKeyInfos map[string]analysisAPIKeyInfo) string {
	if info, ok := apiKeyInfos[apiKeyInfoLookupKey(instanceID, apiKey)]; ok && info.Label != "" {
		return info.Label
	}
	if instanceID == "" {
		return analysisAPIKeyLabel(apiKey, apiKeyInfos)
	}
	return strings.TrimSpace(apiKey)
}

func analysisAPIKeyLabel(apiKey string, apiKeyInfos map[string]analysisAPIKeyInfo) string {
	if info, ok := apiKeyInfos[apiKey]; ok && info.Label != "" {
		return info.Label
	}
	return helper.RedactSensitiveValue(apiKey)
}

func buildAnalysisHeatmapPayload(cells []servicedto.AnalysisHeatmapCell, apiKeyInfos map[string]analysisAPIKeyInfo) analysisHeatmap {
	apiRequests := map[string]int64{}
	apiKeyLabels := map[string]string{}
	modelRequests := map[string]int64{}
	maxTokens := int64(0)
	for _, cell := range cells {
		apiKey, apiKeyLabel := analysisAPIKeyIdentityForInstance(cell.InstanceID, cell.APIKey, apiKeyInfos)
		apiKeyLabels[apiKey] = apiKeyLabel
		apiRequests[apiKey] += cell.Requests
		modelRequests[cell.Model] += cell.Requests
		if cell.TotalTokens > maxTokens {
			maxTokens = cell.TotalTokens
		}
	}
	apiKeys := sortedHeatmapKeysByRequests(apiRequests)
	models := sortedHeatmapKeysByRequests(modelRequests)
	payloadCells := make([]analysisHeatmapCell, 0, len(cells))
	mergedCells := map[[2]string]int{}
	for _, cell := range cells {
		apiKey, _ := analysisAPIKeyIdentityForInstance(cell.InstanceID, cell.APIKey, apiKeyInfos)
		cellKey := [2]string{apiKey, cell.Model}
		if index, merged := mergedCells[cellKey]; merged {
			target := &payloadCells[index]
			if target.InstanceID != cell.InstanceID {
				target.InstanceID = ""
			}
			target.InputTokens += cell.InputTokens
			target.OutputTokens += cell.OutputTokens
			target.CacheReadTokens += cell.CacheReadTokens
			target.CacheCreationTokens += cell.CacheCreationTokens
			target.ReasoningTokens += cell.ReasoningTokens
			target.TotalTokens += cell.TotalTokens
			target.Requests += cell.Requests
			target.CostUSD += cell.CostUSD
			target.CostAvailable = target.CostAvailable && cell.CostAvailable
			continue
		}
		mergedCells[cellKey] = len(payloadCells)
		payloadCells = append(payloadCells, analysisHeatmapCell{
			InstanceID:          cell.InstanceID,
			APIKey:              apiKey,
			Model:               cell.Model,
			InputTokens:         cell.InputTokens,
			OutputTokens:        cell.OutputTokens,
			CacheReadTokens:     cell.CacheReadTokens,
			CacheCreationTokens: cell.CacheCreationTokens,
			ReasoningTokens:     cell.ReasoningTokens,
			TotalTokens:         cell.TotalTokens,
			Requests:            cell.Requests,
			CostUSD:             cell.CostUSD,
			CostAvailable:       cell.CostAvailable,
		})
	}
	maxTokens = 0
	for _, cell := range payloadCells {
		if cell.TotalTokens > maxTokens {
			maxTokens = cell.TotalTokens
		}
	}
	if maxTokens > 0 {
		for index := range payloadCells {
			payloadCells[index].Intensity = float64(payloadCells[index].TotalTokens) / float64(maxTokens)
		}
	}
	return analysisHeatmap{APIKeys: apiKeys, APIKeyLabels: apiKeyLabels, Models: models, Cells: payloadCells}
}

func buildAnalysisModelEfficiencyPayload(items []servicedto.AnalysisModelEfficiencyItem) []analysisModelEfficiency {
	payload := make([]analysisModelEfficiency, 0, len(items))
	for _, item := range items {
		payload = append(payload, analysisModelEfficiency{
			Model:                  item.Model,
			Requests:               item.Requests,
			InputTokens:            item.InputTokens,
			OutputTokens:           item.OutputTokens,
			CacheReadTokens:        item.CacheReadTokens,
			CacheCreationTokens:    item.CacheCreationTokens,
			ReasoningTokens:        item.ReasoningTokens,
			TotalTokens:            item.TotalTokens,
			CostUSD:                item.CostUSD,
			CostAvailable:          item.CostAvailable,
			CostPerRequestUSD:      item.CostPerRequestUSD,
			OutputTokensPerRequest: item.OutputTokensPerRequest,
			CacheReadRate:          item.CacheReadRate,
		})
	}
	return payload
}

func sortedHeatmapKeysByRequests(requestsByKey map[string]int64) []string {
	keys := make([]string, 0, len(requestsByKey))
	for key := range requestsByKey {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		if requestsByKey[keys[i]] == requestsByKey[keys[j]] {
			return keys[i] < keys[j]
		}
		return requestsByKey[keys[i]] > requestsByKey[keys[j]]
	})
	return keys
}

func buildAnalysisModelSpeedPayload(speed servicedto.AnalysisModelSpeed) analysisModelSpeed {
	result := analysisModelSpeed{RangeStart: speed.RangeStart, RangeEnd: speed.RangeEnd, Buckets: make([]analysisModelSpeedBucket, 0, len(speed.Buckets)), Series: make([]analysisModelSpeedSeries, 0, len(speed.Series))}
	for _, bucket := range speed.Buckets {
		result.Buckets = append(result.Buckets, analysisModelSpeedBucket{Start: bucket.Start, End: bucket.End})
	}
	for _, series := range speed.Series {
		samples := make([]analysisModelSpeedSample, 0, len(series.Samples))
		for _, sample := range series.Samples {
			samples = append(samples, analysisModelSpeedSample{SpeedTPSSum: sample.SpeedTPSSum, SpeedSampleCount: sample.SpeedSampleCount, MeanTPS: sample.MeanTPS})
		}
		result.Series = append(result.Series, analysisModelSpeedSeries{Model: series.Model, TotalTokens: series.TotalTokens, SpeedSampleCount: series.SpeedSampleCount, Samples: samples})
	}
	return result
}
