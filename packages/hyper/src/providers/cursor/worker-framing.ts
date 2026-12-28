import { StringDecoder } from 'node:string_decoder'

/** Decode the worker's NDJSON across arbitrary transport byte boundaries. */
export const createWorkerFraming = (line: (value: string) => void) => {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  const accept = (text: string): void => {
    pending += text
    let end = pending.indexOf('\n')
    while (end !== -1) {
      const value = pending.slice(0, end)
      line(value.endsWith('\r') ? value.slice(0, -1) : value)
      pending = pending.slice(end + 1)
      end = pending.indexOf('\n')
    }
  }
  return {
    push: (bytes: Uint8Array): void =>
      accept(decoder.write(Buffer.from(bytes))),
    end: (): void => {
      accept(decoder.end())
      if (pending.length > 0) line(pending)
      pending = ''
    }
  }
}
