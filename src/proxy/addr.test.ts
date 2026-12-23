import { describe, expect, test } from "bun:test";
import { isForbiddenAddress } from "./addr.ts";

describe("업스트림 주소 검사", () => {
  test("사설·루프백·링크로컬·CGNAT·멀티캐스트·예약 IPv4를 거부한다", () => {
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.169.254", "172.16.0.1",
      "172.31.255.255", "192.0.0.8", "192.168.1.1", "198.18.0.1", "198.19.255.255", "224.0.0.1", "239.1.1.1",
      "240.0.0.1", "255.255.255.255",
    ]) {
      expect(isForbiddenAddress(ip), ip).toBe(true);
    }
  });

  test("공인 IPv4는 허용한다", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "198.17.0.1", "198.20.0.1", "151.101.1.69"]) {
      expect(isForbiddenAddress(ip), ip).toBe(false);
    }
  });

  test("루프백·ULA·링크로컬·멀티캐스트·매핑·전환 IPv6를 거부한다", () => {
    for (const ip of [
      "::", "::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "fc00::1", "fd12:3456::1", "fe80::1",
      "fe80::1%eth0", "febf::1", "ff02::1", "2001:db8::1", "2002:7f00:1::1", "2001::1", "100::1",
      "5f00::1", "100:0:0:1::1",
    ]) {
      expect(isForbiddenAddress(ip), ip).toBe(true);
    }
  });

  test("공인 IPv6는 허용한다", () => {
    for (const ip of ["2606:4700:4700::1111", "2a00:1450:4001:81b::200e", "2620:fe::fe"]) {
      expect(isForbiddenAddress(ip), ip).toBe(false);
    }
  });

  test("IP 형식이 아니면 거부한다", () => {
    for (const bad of ["", "localhost", "example.com", "1.2.3", "1.2.3.4.5", "::g"]) {
      expect(isForbiddenAddress(bad), bad).toBe(true);
    }
  });
});
