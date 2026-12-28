import compat from '../compat.json' with { type: 'json' }
import { PROTOCOL_VERSION } from '../src/keeper/protocol.gen.ts'

if (compat.keeper !== PROTOCOL_VERSION) {
  throw new Error('compat.keeper must match the Keeper protocol version')
}
