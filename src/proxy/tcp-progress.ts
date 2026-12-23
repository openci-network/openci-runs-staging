// 상대 커널이 실제로 확인(ACK)한 바이트를 읽는다. socket.write가 받아 준 바이트는 아직 우리 커널에 남아 있을 수 있고,
// 마지막 바이트를 넘긴 뒤에는 drain 이벤트도 오지 않으므로, 상대가 읽고 있는지는 커널에 물어야만 알 수 있다.
import { dlopen } from "bun:ffi";

const F_DUPFD_CLOEXEC = 1030;
const SIOCOUTQ = 0x5411;
const IPPROTO_TCP = 6;
const TCP_INFO = 11;
const TCP_CLOSE = 7;
const SOL_SOCKET = 1;
const SO_LINGER = 13;
const BYTES_ACKED_OFFSET = 120;
const TCP_INFO_BYTES = 256;

// open은 커널 연결이 살아 있는지다. 상대가 보내는 쪽만 닫았으면 true, 리셋됐으면 false다.
export type TcpProgress = { acked: number; unacked: number; open: boolean };

function loadLibc() {
  if (process.platform !== "linux") return null;
  try {
    return dlopen("libc.so.6", {
      fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
      ioctl: { args: ["i32", "u64", "ptr"], returns: "i32" },
      getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
      setsockopt: { args: ["i32", "i32", "i32", "ptr", "u32"], returns: "i32" },
      close: { args: ["i32"], returns: "i32" },
    }).symbols;
  } catch (error) {
    console.error(`openci-proxy: TCP progress is unavailable: ${(error as Error).message}`);
    return null;
  }
}

const libc = loadLibc();
const outq = new Int32Array(1);
const info = new Uint8Array(TCP_INFO_BYTES);
const infoView = new DataView(info.buffer);
const infoLength = new Uint32Array(1);
const lingerZero = new Int32Array([1, 0]);

export class TcpProbe {
  private constructor(private fd: number) {}

  // fd를 복제해 둔다. 런타임이 소켓을 닫은 직후에도 읽을 수 있고, 재사용된 fd 번호를 잘못 읽지 않는다.
  static open(fd: number): TcpProbe | null {
    if (!libc || fd < 0) return null;
    const copy = libc.fcntl(fd, F_DUPFD_CLOEXEC, 0);
    return copy < 0 ? null : new TcpProbe(copy);
  }

  read(): TcpProgress | null {
    if (!libc || this.fd < 0) return null;
    infoLength[0] = TCP_INFO_BYTES;
    if (libc.getsockopt(this.fd, IPPROTO_TCP, TCP_INFO, info, infoLength) !== 0) return null;
    if (infoLength[0]! < BYTES_ACKED_OFFSET + 8) return null;
    if (libc.ioctl(this.fd, SIOCOUTQ, outq) !== 0) return null;
    return { acked: Number(infoView.getBigUint64(BYTES_ACKED_OFFSET, true)), unacked: outq[0]!, open: info[0] !== TCP_CLOSE };
  }

  // abort면 커널에 남은 바이트를 버리고 바로 끊는다. 아니면 읽지 않는 상대에게 커널이 계속 보내려 한다.
  close(abort: boolean): void {
    if (this.fd >= 0 && abort) libc?.setsockopt(this.fd, SOL_SOCKET, SO_LINGER, lingerZero, lingerZero.byteLength);
    if (this.fd >= 0) libc?.close(this.fd);
    this.fd = -1;
  }
}
