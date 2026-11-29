/**
 * packages/core/src/fastpath/bridge.ts
 * Zero-allocation ring buffer + monomorphic V8 tuple hydrator for @nexus-orm/core
 */

export const FastOpcode = {
  EXISTS: 0x01,
  COUNT: 0x02,
  FIND_UNIQUE: 0x03,
  FILTERED_TUPLES: 0x04,
} as const;

export function compileTupleHydrator<T = Record<string, unknown>>(
  columns: readonly string[]
): (tuple: unknown[]) => T {
  const assignments = columns
    .map((col, idx) => `${JSON.stringify(col)}: r[${idx}]`)
    .join(', ');
  // eslint-disable-next-line no-new-func
  return new Function('r', `return { ${assignments} };`) as (tuple: unknown[]) => T;
}

export class FrameRingBuffer {
  private readonly slots: ArrayBuffer[];
  private readonly views: DataView[];
  private readonly bytes: Uint8Array[];
  private cursor = 0;

  constructor(slotCount = 16, slotByteLength = 4096) {
    this.slots = Array.from({ length: slotCount }, () => new ArrayBuffer(slotByteLength));
    this.views = this.slots.map((buf) => new DataView(buf));
    this.bytes = this.slots.map((buf) => new Uint8Array(buf));
  }

  public encodeLookupFrame(
    opcode: number,
    tableId: number,
    keyValue: string | number | bigint | null
  ): Uint8Array {
    const idx = this.cursor;
    this.cursor = (this.cursor + 1) & (this.slots.length - 1);
    
    if (!view || !out) {
      throw new Error("Nexus fastpath: failed to acquire buffer view from ring buffer");
    }

    const view = this.views[idx];
    const out = this.bytes[idx];
    view!.setUint8(0, opcode);
    view!.setUint16(1, tableId, true);

    if (keyValue === null || keyValue === undefined) {
      view!.setUint8(3, 0x00);
      view!.setUint16(4, 0, true);
      return out!.subarray(0, 6);
    }

    if (typeof keyValue === 'number') {
      if (Number.isInteger(keyValue)) {
        view!.setUint8(3, 0x01);
        view!.setUint16(4, 8, true);
        view!.setBigInt64(6, BigInt(keyValue), true);
      } else {
        view!.setUint8(3, 0x02);
        view!.setUint16(4, 8, true);
        view!.setFloat64(6, keyValue, true);
      }
      return out!.subarray(0, 14);
    }

    if (typeof keyValue === 'bigint') {
      view!.setUint8(3, 0x01);
      view!.setUint16(4, 8, true);
      view!.setBigInt64(6, keyValue, true);
      return out!.subarray(0, 14);
    }

    const encoded = new TextEncoder().encode(String(keyValue));
    view!.setUint8(3, 0x03);
    view!.setUint16(4, encoded.byteLength, true);
    out!.set(encoded, 6);
    return out!.subarray(0, 6 + encoded.byteLength);
  }
}
