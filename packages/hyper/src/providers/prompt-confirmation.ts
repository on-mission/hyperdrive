import type { JsonValue } from '../events/values.js'
import { type MessageAnchor, sourceKey } from '../keeper/record.js'
import type { FoldOutput } from './contract.js'

/** The caller supplies an inbound harness frame that proves this prompt began. */
export const confirmPrompt = <Body extends JsonValue>(
  out: FoldOutput<Body>[],
  anchor: MessageAnchor,
  commandId: string,
  turnId: string,
  evidence: JsonValue
): void => {
  out.push({
    type: 'event',
    key: sourceKey({ anchor, kind: 'turn.confirmed', vendorId: commandId }),
    event: { type: 'turn.confirmed', commandId, turnId, evidence }
  })
}
