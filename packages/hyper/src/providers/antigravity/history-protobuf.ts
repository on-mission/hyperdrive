import type { HistoryRecord } from '../../usage/history.js'
import { HistoryCache } from '../../usage/history-cache.js'
import { antigravityRateModel } from './prices.js'

// Field numbers and model fallbacks follow T3 Code's MIT-licensed
// antigravityUsageReader.ts (apps/server/src/provider/Drivers).
type Value = number | bigint | Uint8Array
type Fields = Map<number, Value[]>
const decoder = new TextDecoder('utf-8', { fatal: true })
const rootFields = new Set([1])
const generationFields = new Set([3, 4, 9, 17, 19, 21])
const stepFields = new Set([1, 8, 9, 24, 28])
const modelFields = new Set([1, 8, 12])
const usageFields = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12])
const tokenFields = new Set([2, 3, 4, 5, 9, 10])
const timeFields = new Set([1, 2])
type DecodeContext = { onIncomplete: () => void }

const fields = (
  bytes: Uint8Array,
  wanted: ReadonlySet<number>,
  context: DecodeContext,
  recoverRetryField?: number
): Fields => {
  const result: Fields = new Map()
  let offset = 0
  const varint = (): number | bigint => {
    let value = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++]
      if (byte === undefined || (shift === 63n && byte > 1))
        throw new Error('Invalid protobuf varint')
      value |= BigInt(byte & 127) << shift
      if (byte < 128)
        return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value
    }
    throw new Error('Invalid protobuf varint')
  }
  while (offset < bytes.length) {
    const tag = varint()
    if (typeof tag !== 'number' || tag < 8)
      throw new Error('Invalid protobuf tag')
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    let value: Value
    if (wire === 0) value = varint()
    else if (wire === 1 || wire === 2 || wire === 5) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4
      if (typeof length !== 'number' || length > bytes.length - offset)
        throw new Error('Truncated protobuf field')
      if (wanted === usageFields && tokenFields.has(field)) {
        offset += length
        const existing = result.get(field)
        if (existing) existing.push(NaN)
        else result.set(field, [NaN])
        continue
      }
      if (wire !== 2 || !wanted.has(field)) {
        offset += length
        continue
      }
      value = bytes.subarray(offset, offset + length)
      offset += length
    } else {
      if (field !== recoverRetryField)
        throw new Error('Unsupported protobuf wire type')
      // A broken trailing retry cannot invalidate an earlier primary usage.
      const retries = result.get(field) ?? []
      retries.push(0)
      result.set(field, retries)
      context.onIncomplete()
      break
    }
    if (!wanted.has(field)) continue
    const existing = result.get(field)
    if (existing) existing.push(value)
    else result.set(field, [value])
  }
  return result
}
const numberAt = (data: Fields, field: number): number => {
  const value = data.get(field)?.[0]
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0
}
const tokenCountAt = (data: Fields, field: number): number | null => {
  if (!data.has(field)) return 0
  const values = data.get(field) ?? []
  if (
    values.some(
      value =>
        typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0
    )
  )
    return null
  const value = values[0]
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null
}
const bytesAt = (data: Fields, field: number): Uint8Array | undefined => {
  const value = data.get(field)?.[0]
  return value instanceof Uint8Array ? value : undefined
}
const nested = (
  data: Fields,
  field: number,
  wanted: ReadonlySet<number>,
  context: DecodeContext,
  recoverRetryField?: number
) => {
  const value = bytesAt(data, field)
  return value
    ? fields(value, wanted, context, recoverRetryField)
    : new Map<number, Value[]>()
}
const usageKeys = (usage: Fields): string[] | null => {
  const keys: string[] = []
  for (const field of [11, 12, 7]) {
    for (const [index, value] of (usage.get(field) ?? []).entries()) {
      if (!(value instanceof Uint8Array)) return null
      try {
        const id = decoder.decode(value).trim()
        if (index === 0 && id) keys.push(`antigravity:${field}:${id}`)
      } catch {
        return null
      }
    }
  }
  return keys
}
const timestamp = (data: Fields): number | null => {
  const seconds = numberAt(data, 1)
  const ms = seconds * 1000 + Math.floor(numberAt(data, 2) / 1_000_000)
  return seconds > 0 && Number.isSafeInteger(ms) ? ms : null
}
export const trajectoryTimestamp = (bytes: Uint8Array): number | null => {
  const context = { onIncomplete: () => {} }
  return timestamp(
    nested(fields(bytes, new Set([2]), context), 2, timeFields, context)
  )
}

const modelIds: Readonly<Record<number, string>> = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1016: 'gemini-3.1-pro',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1084: 'gemini-3-flash-preview',
  1047: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1402: 'claude-opus-5-5',
  1417: 'gemini-4-argon',
  1418: 'gemini-4-argon',
  1419: 'gemini-4-argon',
  1427: 'gemini-4-carbon',
  1437: 'gemini-4-carbon',
  1525: 'gemini-4-hydrogen',
  1526: 'gemini-4-hydrogen',
  1527: 'gemini-4-hydrogen',
  1532: 'gemini-4-neon',
  1533: 'gemini-4-neon',
  1537: 'gemini-pro-orchestrator-neon',
  1667: 'gemini-pro-orchestrator',
  1669: 'gemini-4-hydrogen-orchestrator',
  1681: 'gemini-pro-orchestrator-argon'
}
const modelName = (name: string): string => {
  const normalized = name
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)\s*$/, '-$1')
    .replace(/\s+/g, '-')
  return normalized.startsWith('claude-')
    ? normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1')
        .replaceAll('.', '-')
    : normalized
}
const concrete = (model: string) =>
  /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
  !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)

export type Candidate = {
  record: HistoryRecord
  modelId: number
  modelQuality: number
  timestampQuality: number
  keys: string[]
}
export type Metadata = {
  model: string
  modelId: number
  timestampMs: number | null
  usages: Fields[]
  malformedRetries: number
  incomplete: boolean
}
export const decodeMetadata = (bytes: Uint8Array, step: boolean): Metadata => {
  let incomplete = false
  const context: DecodeContext = {
    onIncomplete: () => {
      incomplete = true
    }
  }
  const root = fields(
    bytes,
    step ? stepFields : rootFields,
    context,
    step ? 28 : undefined
  )
  if (!step && !bytesAt(root, 1) && !incomplete)
    throw new Error('Missing generation metadata')
  const data = step ? root : nested(root, 1, generationFields, context, 17)
  const model = step ? nested(data, 24, modelFields, context) : data
  const primary = bytesAt(data, step ? 9 : 4)
  // Copy selected fields so a small usage does not retain the entire blob.
  const completeUsage = (value: Uint8Array): Fields | null => {
    let complete = true
    const usage = fields(value.slice(), usageFields, {
      onIncomplete: () => {
        complete = false
        context.onIncomplete()
      }
    })
    return complete ? usage : null
  }
  const usages: Fields[] = []
  if (primary) {
    const usage = completeUsage(primary)
    if (usage) usages.push(usage)
  }
  let malformedRetries = 0
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    try {
      if (!(retry instanceof Uint8Array))
        throw new Error('Invalid retry metadata')
      const value = bytesAt(fields(retry, new Set([2]), context), 2)
      if (value) {
        const usage = completeUsage(value)
        if (usage) usages.push(usage)
      }
    } catch {
      malformedRetries += 1
    }
  }
  const decodedModelName = (field: number) => {
    const value = bytesAt(model, field)
    if (!value) return ''
    try {
      return modelName(decoder.decode(value).trim())
    } catch {
      return ''
    }
  }
  const names = [
    decodedModelName(step ? 12 : 19),
    decodedModelName(step ? 8 : 21)
  ]
  return {
    model:
      names.find(concrete) ??
      names.find(name => name && !/^model[_-]/.test(name)) ??
      '',
    modelId:
      numberAt(model, step ? 1 : 3) || (usages[0] ? numberAt(usages[0], 1) : 0),
    timestampMs: step
      ? (timestamp(nested(data, 8, timeFields, context)) ??
        timestamp(nested(data, 1, timeFields, context)))
      : timestamp(
          nested(nested(data, 9, new Set([4]), context), 4, timeFields, context)
        ),
    usages,
    malformedRetries,
    incomplete
  }
}

const usageIdentity = (
  idx: number,
  usageIndex: number,
  entry: Metadata,
  usage: Fields,
  modelId = numberAt(usage, 1) || entry.modelId
) =>
  JSON.stringify([
    idx,
    usageIndex,
    modelId,
    modelId ? '' : entry.model,
    ...[2, 3, 4, 5, 9, 10].map(field => numberAt(usage, field))
  ])

const usageShape = (idx: number, usageIndex: number, usage: Fields) =>
  JSON.stringify([
    idx,
    usageIndex,
    ...[2, 3, 4, 5, 9, 10].map(field => numberAt(usage, field))
  ])

const usageTokens = (usage: Fields) => {
  const uncachedInput = tokenCountAt(usage, 2)
  const outputTotal = tokenCountAt(usage, 3)
  const cacheCreation = tokenCountAt(usage, 4)
  const cachedRead = tokenCountAt(usage, 5)
  const reasoning = tokenCountAt(usage, 9)
  const otherOutput = tokenCountAt(usage, 10)
  if (
    uncachedInput === null ||
    outputTotal === null ||
    cacheCreation === null ||
    cachedRead === null ||
    reasoning === null ||
    otherOutput === null
  )
    return null
  const input = uncachedInput + cachedRead + cacheCreation
  const output = Math.max(outputTotal, reasoning + otherOutput)
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return null
  return { input, cachedRead, cacheCreation, output, reasoning }
}

export const candidatesOf = async (
  sessionId: string,
  generations: readonly { idx: number; entry: Metadata }[],
  steps: readonly { idx: number; entry: Metadata }[],
  trajectoryMs: number | null,
  fallbackMs: number,
  stopIfCancelled: () => void
): Promise<{ candidates: Candidate[]; malformed: number }> => {
  const yieldBatch = HistoryCache.batchYield(stopIfCancelled)
  const results: Candidate[] = []
  let malformed = 0
  const generationIds = new Map<string, number | null>()
  for (const { idx, entry } of generations)
    for (const [usageIndex, usage] of entry.usages.entries()) {
      const pause = yieldBatch()
      if (pause !== undefined) await pause
      if (usageTokens(usage) === null || usageKeys(usage) === null) continue
      const shape = usageShape(idx, usageIndex, usage)
      const modelId = numberAt(usage, 1) || entry.modelId
      generationIds.set(shape, generationIds.has(shape) ? null : modelId)
    }
  const modelIdFor = (
    source: 'step' | 'generation',
    idx: number,
    usageIndex: number,
    entry: Metadata,
    usage: Fields
  ) => {
    const own = numberAt(usage, 1) || entry.modelId
    return source === 'step' && own === 0
      ? (generationIds.get(usageShape(idx, usageIndex, usage)) ?? 0)
      : own
  }
  const identities = new Map<string, { step: number; generation: number }>()
  type Observation = {
    source: 'step' | 'generation'
    modelId: number
    model: string
    timestampMs: number | null
    counts: number[]
    idless: boolean
  }
  const positions = new Map<string, Observation[]>()
  for (const [source, entries] of [
    ['step', steps],
    ['generation', generations]
  ] as const)
    for (const { idx, entry } of entries)
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const pause = yieldBatch()
        if (pause !== undefined) await pause
        if (usageTokens(usage) === null) continue
        const keys = usageKeys(usage)
        if (keys === null) continue
        const modelId = modelIdFor(source, idx, usageIndex, entry, usage)
        const key = usageIdentity(idx, usageIndex, entry, usage, modelId)
        const counts = identities.get(key) ?? { step: 0, generation: 0 }
        counts[source] += 1
        identities.set(key, counts)
        const position = JSON.stringify([idx, usageIndex])
        const observations = positions.get(position) ?? []
        observations.push({
          source,
          modelId,
          model: entry.model,
          timestampMs: entry.timestampMs,
          counts: [2, 3, 4, 5, 9, 10].map(field => numberAt(usage, field)),
          idless: keys.length === 0
        })
        positions.set(position, observations)
      }
  const unequalPairs = new Set<string>()
  for (const [position, observations] of positions) {
    const pause = yieldBatch()
    if (pause !== undefined) await pause
    if (observations.length !== 2) continue
    const [first, second] = observations
    if (
      !first ||
      !second ||
      first.source === second.source ||
      !first.idless ||
      !second.idless ||
      (first.timestampMs !== null &&
        second.timestampMs !== null &&
        first.timestampMs !== second.timestampMs) ||
      (first.modelId && second.modelId && first.modelId !== second.modelId) ||
      (first.model && second.model && first.model !== second.model)
    )
      continue
    // A later copy can only add counts. Mixed increases/decreases do not
    // establish which observation is the more complete one.
    const firstDominates = first.counts.every(
      (count, index) => count >= (second.counts[index] ?? 0)
    )
    const secondDominates = second.counts.every(
      (count, index) => count >= (first.counts[index] ?? 0)
    )
    if (firstDominates || secondDominates) unequalPairs.add(position)
  }
  const generationModels = new Map(
    generations.map(item => [item.idx, item.entry])
  )
  for (const [source, entries] of [
    ['step', steps],
    ['generation', generations]
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const pause = yieldBatch()
        if (pause !== undefined) await pause
        const tokens = usageTokens(usage)
        if (tokens === null) {
          malformed += 1
          continue
        }
        const modelId = modelIdFor(source, idx, usageIndex, entry, usage)
        const generation =
          source === 'step' ? generationModels.get(idx) : undefined
        const matches = (item: Metadata) =>
          modelId === 0 || item.modelId === modelId
        const named =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : ''
        if (tokens.input + tokens.output === 0) continue
        const keys = usageKeys(usage)
        if (keys === null) {
          malformed += 1
          continue
        }
        const identity = usageIdentity(idx, usageIndex, entry, usage, modelId)
        const counts = identities.get(identity)
        if (keys.length === 0) {
          const position = JSON.stringify([idx, usageIndex])
          if (unequalPairs.has(position))
            keys.push(`antigravity:${sessionId}:paired-position:${position}`)
          else if (counts?.step === 1 && counts.generation === 1)
            keys.push(`antigravity:${sessionId}:paired:${identity}`)
        }
        const model =
          named ||
          modelIds[modelId] ||
          (modelId > 0 ? `antigravity-model-${modelId}` : 'antigravity-unknown')
        const rateModel = antigravityRateModel(model)
        results.push({
          record: {
            timestampMs: entry.timestampMs ?? trajectoryMs ?? fallbackMs,
            model,
            ...(rateModel === model ? {} : { rateModel }),
            vendorSessionId: sessionId,
            parentVendorSessionId: null,
            tokens: {
              input: tokens.input,
              cachedRead: tokens.cachedRead,
              cacheCreation: tokens.cacheCreation,
              cacheCreationExtended: 0,
              output: tokens.output,
              reasoning: Math.min(tokens.output, tokens.reasoning)
            },
            speed: 'standard',
            // Non-Gemini models in Antigravity IDE history (e.g. Claude, GPT-OSS)
            // are not priced against Gemini API rates.
            priced: model.startsWith('gemini-'),
            dedupeKey:
              keys[0] ??
              `antigravity:${sessionId}:${source}:${index}:${usageIndex}`
          },
          modelId,
          modelQuality: concrete(named)
            ? 4
            : named
              ? 1
              : modelIds[modelId]
                ? 2
                : 0,
          timestampQuality:
            entry.timestampMs !== null ? 2 : trajectoryMs !== null ? 1 : 0,
          keys
        })
      }
    }
  }
  return { candidates: results, malformed }
}
