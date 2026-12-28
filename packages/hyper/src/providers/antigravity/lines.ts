/** ACP uses UTF-8 JSON records separated by a single newline byte. Keeping
 * the incomplete bytes intact also makes the decoder state checkpointable. */
export class AntigravityLines {
  private remainder: Buffer

  constructor(remainder: Uint8Array = new Uint8Array()) {
    this.remainder = Buffer.from(remainder)
  }

  push(chunk: Uint8Array): Buffer[] {
    const bytes = Buffer.concat([this.remainder, chunk])
    const lines: Buffer[] = []
    let start = 0
    for (;;) {
      const end = bytes.indexOf(10, start)
      if (end === -1) break
      lines.push(bytes.subarray(start, end))
      start = end + 1
    }
    this.remainder = Buffer.from(bytes.subarray(start))
    return lines
  }

  pending(): Uint8Array {
    return Buffer.from(this.remainder)
  }
}
