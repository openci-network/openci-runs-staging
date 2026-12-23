// 업스트림으로 나가도 되는 주소인지 판정한다. 사설·루프백·링크로컬·CGNAT·멀티캐스트·예약 대역은 모두 거부한다.
import { isIPv4, isIPv6 } from "node:net";

function v4Bytes(ip: string): number[] {
  return ip.split(".").map(Number);
}

function inV4(b: number[], base: string, bits: number): boolean {
  const target = v4Bytes(base);
  let left = bits;
  for (let i = 0; i < 4 && left > 0; i++, left -= 8) {
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
    if (((b[i] ?? 0) & mask) !== ((target[i] ?? 0) & mask)) return false;
  }
  return true;
}

const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

// "::", "::1", "::ffff:1.2.3.4", "fe80::1%eth0" 같은 표기를 16바이트로 푼다. 형식이 틀리면 null.
function v6Bytes(raw: string): number[] | null {
  let text = raw.split("%")[0]!;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (!isIPv4(dotted[1]!)) return null;
    const [a, b, c, d] = v4Bytes(dotted[1]!) as [number, number, number, number];
    text = text.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 0xff);
  }
  return out.length === 16 ? out : null;
}

// 상위 비트 비교: 16바이트 주소가 prefix(16진 그룹)/bits 에 속하는가.
function inV6(b: number[], prefix: number[], bits: number): boolean {
  for (let i = 0; i * 8 < bits; i++) {
    const left = bits - i * 8;
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
    if (((b[i] ?? 0) & mask) !== ((prefix[i] ?? 0) & mask)) return false;
  }
  return true;
}

const g = (...groups: number[]): number[] => groups.flatMap((n) => [n >> 8, n & 0xff]);

const V6_BLOCKED: [number[], number][] = [
  [g(0x0000), 8], // ::, ::1, IPv4 매핑(::ffff:0:0/96) 포함
  [g(0x0064, 0xff9b), 32], // NAT64
  [g(0x0100), 64], // discard-only
  [g(0x0100, 0x0000, 0x0000, 0x0001), 64], // RFC 9780 더미 접두사
  [g(0x5f00), 16], // SRv6 SID
  [g(0x2001), 23], // IETF 프로토콜 할당, Teredo
  [g(0x2001, 0x0db8), 32], // 문서용
  [g(0x2002), 16], // 6to4
  [g(0x3fff), 20], // 문서용
  [g(0xfc00), 7], // ULA
  [g(0xfe80), 10], // 링크로컬
  [g(0xfec0), 10], // 사이트로컬(폐기)
  [g(0xff00), 8], // 멀티캐스트
];

// IP가 아니거나 해석할 수 없으면 거부 쪽(true)으로 판정한다.
export function isForbiddenAddress(ip: string): boolean {
  if (isIPv4(ip)) {
    const b = v4Bytes(ip);
    return V4_BLOCKED.some(([base, bits]) => inV4(b, base, bits));
  }
  if (isIPv6(ip)) {
    const b = v6Bytes(ip);
    return !b || V6_BLOCKED.some(([prefix, bits]) => inV6(b, prefix, bits));
  }
  return true;
}
