function utf8CharLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc0 && lead < 0xe0) return 2;
  if (lead >= 0xe0 && lead < 0xf0) return 3;
  if (lead >= 0xf0 && lead < 0xf8) return 4;
  return 1;
}

function completeUtf8PrefixLength(buf: Buffer): number {
  let i = buf.length - 1;
  while (i >= 0 && buf.length - i < 4) {
    const byte = buf[i];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    i -= 1;
  }
  const lead = buf[i];
  if (lead === undefined) return buf.length;
  return buf.length - i < utf8CharLength(lead) ? i : buf.length;
}

function utf8TailStart(buf: Buffer): number {
  let i = 0;
  while (i < buf.length) {
    const byte = buf[i];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    i += 1;
  }
  return i;
}

export class LogCapture {
  total = 0;
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer = Buffer.alloc(0);
  private readonly headMax: number;
  private readonly tailMax: number;

  constructor(max: number) {
    this.headMax = Math.floor(max / 2);
    this.tailMax = max - this.headMax;
  }

  push(chunk: Uint8Array): void {
    this.total += chunk.byteLength;
    let rest = chunk;
    if (this.headBytes < this.headMax) {
      const take = Math.min(this.headMax - this.headBytes, rest.byteLength);
      this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.byteLength > 0) {
      this.tail = Buffer.concat([this.tail, rest]);
      if (this.tail.byteLength > this.tailMax) this.tail = this.tail.subarray(this.tail.byteLength - this.tailMax);
    }
  }

  text(): string {
    const dropped = this.total - this.headBytes - this.tail.byteLength;
    if (dropped === 0) return Buffer.concat([...this.head, this.tail]).toString("utf8");
    const head = Buffer.concat(this.head);
    const marker = `\n[... ${dropped} bytes of output truncated ...]\n`;
    return (
      head.subarray(0, completeUtf8PrefixLength(head)).toString("utf8") +
      marker +
      this.tail.subarray(utf8TailStart(this.tail)).toString("utf8")
    );
  }
}
