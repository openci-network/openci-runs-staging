import { describe, expect, test } from "bun:test";
import { mintProxyToken, verifyProxyToken } from "./token.ts";

const SECRET = "s".repeat(40);
const RUN_ID = "3f2b8c1e-5a7d-4e90-9b1c-0d4e6f7a8b9c";
const NOW = 1_700_000_000_000;

describe("프록시 토큰", () => {
  test("발급한 토큰은 유효 기간 안에서 검증된다", () => {
    const token = mintProxyToken(SECRET, RUN_ID, 60_000, NOW);
    expect(token).toMatch(/^[0-9a-f-]{36}\.\d+\.[0-9a-f]{64}$/);
    expect(verifyProxyToken(SECRET, token, NOW + 59_999)).toEqual({ ok: true, runId: RUN_ID, expiresMs: NOW + 60_000 });
  });

  test("만료 시각이 되면 거부한다", () => {
    const token = mintProxyToken(SECRET, RUN_ID, 60_000, NOW);
    expect(verifyProxyToken(SECRET, token, NOW + 60_000)).toEqual({ ok: false, reason: "expired" });
  });

  test("runId, 만료 시각, HMAC 변조와 다른 비밀값은 서명 오류다", () => {
    const [id, exp, mac] = mintProxyToken(SECRET, RUN_ID, 60_000, NOW).split(".") as [string, string, string];
    const otherId = "00000000-5a7d-4e90-9b1c-0d4e6f7a8b9c";
    expect(verifyProxyToken(SECRET, `${otherId}.${exp}.${mac}`, NOW)).toEqual({ ok: false, reason: "signature" });
    expect(verifyProxyToken(SECRET, `${id}.${Number(exp) + 1}.${mac}`, NOW)).toEqual({ ok: false, reason: "signature" });
    const flipped = (mac[0] === "0" ? "1" : "0") + mac.slice(1);
    expect(verifyProxyToken(SECRET, `${id}.${exp}.${flipped}`, NOW)).toEqual({ ok: false, reason: "signature" });
    expect(verifyProxyToken("x".repeat(40), `${id}.${exp}.${mac}`, NOW)).toEqual({ ok: false, reason: "signature" });
  });

  test("형식이 틀린 토큰은 format 오류다", () => {
    const token = mintProxyToken(SECRET, RUN_ID, 60_000, NOW);
    for (const bad of ["", "abc", `${token}.extra`, token.toUpperCase(), `not-a-uuid.${NOW}.${"a".repeat(64)}`, token.slice(0, -2)]) {
      expect(verifyProxyToken(SECRET, bad, NOW)).toEqual({ ok: false, reason: "format" });
    }
  });

  test("UUID가 아닌 runId와 0 이하 ttl은 발급하지 않는다", () => {
    expect(() => mintProxyToken(SECRET, "run-1", 1000, NOW)).toThrow();
    expect(() => mintProxyToken(SECRET, RUN_ID, 0, NOW)).toThrow();
  });
});
