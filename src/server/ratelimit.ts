export type RateLimitKey = string | number;

// 키(GitHub 계정·저장소 id)별 슬라이딩 창의 호출 횟수 제한. 메모리에만 있으므로 재시작하면 초기화된다.
export class RateLimiter {
  private hits = new Map<RateLimitKey, number[]>();

  constructor(
    private max: number,
    private windowMs: number,
    private now: () => number,
  ) {}

  allow(key: RateLimitKey): boolean {
    if (!Number.isFinite(this.max)) return true;
    const recent = this.recent(key);
    if (recent.length >= this.max) return false;
    recent.push(this.now());
    this.hits.set(key, recent);
    return true;
  }

  sweep(): void {
    for (const key of this.hits.keys()) if (this.recent(key).length === 0) this.hits.delete(key);
  }

  private recent(key: RateLimitKey): number[] {
    const since = this.now() - this.windowMs;
    return (this.hits.get(key) ?? []).filter((at) => at > since);
  }
}
