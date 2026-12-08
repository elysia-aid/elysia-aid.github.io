/**
 * vsock 프레임(이슈 #136). 4바이트 빅엔디언 길이 + 본문(UTF-8 JSON). 한 연결에서 요청·응답을 차례로 주고받는다.
 * 호스트 중계는 본문을 열지 않고 이 틀만 씌우고 벗긴다.
 */

export class FrameError extends Error {
  /** 같은 묶음 안에서 오류 앞에 온 완성된 프레임(받는 쪽은 이것을 처리한 뒤 연결을 닫는다) */
  readonly frames: Uint8Array[];
  constructor(message: string, frames: Uint8Array[] = []) {
    super(`frame: ${message}`);
    this.name = "FrameError";
    this.frames = frames;
  }
}

export function encodeFrame(payload: Uint8Array, maxBytes: number): Uint8Array {
  if (payload.length === 0) throw new FrameError("empty payload");
  if (payload.length > maxBytes) throw new FrameError(`payload over ${maxBytes} bytes`);
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, payload.length, false);
  out.set(payload, 4);
  return out;
}

/**
 * 조각난 바이트를 받아 완성된 프레임을 돌려준다. 빈 프레임·상한 초과는 FrameError(그 연결은 닫는다).
 * FrameError.frames에 오류 앞의 완성된 프레임을 담는다. 오류 뒤에는 이 디코더를 더 쓰지 않는다.
 */
export class FrameDecoder {
  private buf = new Uint8Array(0);
  constructor(private readonly maxBytes: number) {}

  push(chunk: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    const frames: Uint8Array[] = [];
    let p = 0;
    while (merged.length - p >= 4) {
      const n = new DataView(merged.buffer, merged.byteOffset + p, 4).getUint32(0, false);
      if (n === 0) throw new FrameError("empty payload", frames);
      if (n > this.maxBytes) throw new FrameError(`payload over ${this.maxBytes} bytes`, frames);
      if (merged.length - p - 4 < n) break;
      frames.push(merged.slice(p + 4, p + 4 + n));
      p += 4 + n;
    }
    this.buf = merged.slice(p);
    return frames;
  }

  /** 끝나지 않은 프레임 바이트가 남았는지(연결이 끝날 때 잘린 요청 판정용) */
  get pending(): number {
    return this.buf.length;
  }
}
