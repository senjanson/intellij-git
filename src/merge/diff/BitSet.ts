/** com.intellij.util.diff.BitSet: a growable bit set; reads past the end are `false`. */
export class BitSet {
  private bits: Uint8Array;
  private size: number;

  constructor(size = 64) {
    this.bits = new Uint8Array(Math.max(size, 1));
    this.size = size;
  }

  get(index: number): boolean {
    if (index < 0) throw new RangeError(`Index out of bounds: ${index}`);
    if (index >= this.size) return false;
    return this.bits[index] === 1;
  }

  /** set(index, value) */
  set(index: number, value: boolean): void {
    this.ensureCapacity(index);
    this.bits[index] = value ? 1 : 0;
  }

  /** set(from, to, value = true): bits in [from, to). */
  setRange(from: number, to: number, value = true): void {
    if (from < 0 || to - 1 < -1) throw new RangeError(`Wrong range: [${from}, ${to})`);
    if (from > to - 1) return;
    this.ensureCapacity(to - 1);
    this.bits.fill(value ? 1 : 0, from, to);
  }

  private ensureCapacity(index: number): void {
    if (index < 0) throw new RangeError(`Index out of bounds: ${index}`);
    if (index >= this.size) {
      this.size = index + 1;
      if (index >= this.bits.length) {
        const grown = new Uint8Array(Math.max(index + 1, this.bits.length * 2));
        grown.set(this.bits);
        this.bits = grown;
      }
    }
  }
}
