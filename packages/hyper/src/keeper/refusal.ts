import type { Refusal } from './protocol.gen.js'

/** A Keeper refusal remains structured across the transport boundary. */
export class KeeperRefusal extends Error {
  readonly refusal: Refusal
  constructor(refusal: Refusal) {
    super(refusal.code)
    this.refusal = refusal
  }
}
