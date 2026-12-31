// Generated from message-tail-worker.ts by `pnpm run worker:write`.
export const messageTailWorker = `"use strict";

// src/host/message-tail-worker.ts
var import_node_crypto2 = require("node:crypto");
var import_node_sqlite = require("node:sqlite");
var import_node_v82 = require("node:v8");
var import_node_worker_threads = require("node:worker_threads");

// src/host/checkpoint-operations.ts
var chunkLength = 32 * 1024;
function* checkpointOperations(value) {
  let next2 = 0;
  const objects = /* @__PURE__ */ new WeakMap();
  function* visit(value2) {
    if (value2 !== null && typeof value2 === "object") {
      const existing = objects.get(value2);
      if (existing !== void 0) return existing;
      const id2 = next2++;
      objects.set(value2, id2);
      if (value2 instanceof Map) {
        yield ["new", id2, "map"];
        for (const [key, child] of value2)
          yield ["put", id2, yield* visit(key), yield* visit(child)];
      } else if (value2 instanceof Set) {
        yield ["new", id2, "set"];
        for (const child of value2) {
          const ref = yield* visit(child);
          yield ["put", id2, ref, ref];
        }
      } else {
        yield ["new", id2, Array.isArray(value2) ? "array" : "object"];
        for (const key in value2)
          if (Object.hasOwn(value2, key))
            yield [
              "put",
              id2,
              yield* visit(key),
              yield* visit(Reflect.get(value2, key))
            ];
      }
      return id2;
    }
    const id = next2++;
    if (typeof value2 === "string" && value2.length > chunkLength) {
      yield ["new", id, "string"];
      for (let offset = 0; offset < value2.length; offset += chunkLength)
        yield ["chunk", id, value2.slice(offset, offset + chunkLength)];
      yield ["join", id];
    } else yield ["value", id, value2];
    return id;
  }
  yield* visit(value);
}
function applyOperations(refs2, operations) {
  for (const [kind, id, a, b] of operations) {
    const ref = refs2[id];
    if (kind === "value") refs2[id] = a;
    else if (kind === "new")
      refs2[id] = a === "map" ? /* @__PURE__ */ new Map() : a === "set" ? /* @__PURE__ */ new Set() : a === "object" ? {} : a === "array" ? [] : "";
    else if (kind === "chunk") refs2[id] = String(ref) + a;
    else if (kind === "put") {
      if (ref instanceof Map) ref.set(refs2[a], refs2[b]);
      else if (ref instanceof Set) ref.add(refs2[a]);
      else
        Object.defineProperty(ref, refs2[a], {
          value: refs2[b],
          enumerable: true,
          writable: true,
          configurable: true
        });
    }
  }
}

// src/host/raw-history-codec.ts
var import_node_crypto = require("node:crypto");
var literalRawHistory = 0;
var chunkedRawHistory = 1;
var minChunkBytes = 1024;
var maxChunkBytes = 16384;
var minEncodeBytes = 8192;
var sampleBytes = 64 * 1024;
var writeBudgetBytes = 1024 * 1024;
var rawHistoryWriteBudget = () => ({ remaining: writeBudgetBytes });
var spend = (budget, bytes) => {
  if (budget.remaining < bytes) return false;
  budget.remaining -= bytes;
  return true;
};
var maxEncodeBytes = 4 * 1024 * 1024;
var chunkRowOverhead = 96;
var digestBytes = 32;
var headerBytes = 4 + digestBytes;
var idBytes = 8;
var gearWords = [
  995966077,
  545142748,
  2018339002,
  2433888390,
  3444738063,
  2284745368,
  3939470926,
  436063399,
  3273603165,
  4224803627,
  492775168,
  505785318,
  2199063518,
  1016781201,
  3300009319,
  1855682121,
  2855443241,
  3767448729,
  3061828562,
  509050200,
  2603690,
  3660238699,
  3824102746,
  3342606886,
  143716941,
  1859326647,
  2819219510,
  2233302142,
  4037475934,
  1300507,
  486695684,
  1160571924,
  59131442,
  1687037071,
  3450523453,
  3448945076,
  4125102822,
  1008236630,
  2288187859,
  2182873270,
  2821681976,
  1963945866,
  509099462,
  3251309423,
  2050049462,
  2537793521,
  2880573422,
  1078462443,
  2974498046,
  129514077,
  3118213001,
  2329647631,
  923006441,
  464151230,
  3473651814,
  2170518936,
  1033398212,
  514448595,
  467794533,
  1143730732,
  338693540,
  3310760409,
  3868781003,
  3327417497,
  1197674622,
  3327038117,
  3327664636,
  1701407268,
  1981377542,
  1210249399,
  1213982785,
  4082261505,
  4132617372,
  2241286133,
  3403167023,
  2901009385,
  711905756,
  3946178958,
  3337913274,
  3692128271,
  1023249431,
  3922662129,
  2310552670,
  782591089,
  2925944061,
  618893993,
  3962815717,
  80447765,
  1069134175,
  3388896337,
  3623690193,
  2489262485,
  833478789,
  876867544,
  626982040,
  1675748050,
  283817472,
  2371240655,
  1190152291,
  628803588,
  2771239978,
  2023368659,
  3668631452,
  3883595109,
  1799855317,
  1032322747,
  1661592275,
  4181571375,
  3312685051,
  2854222294,
  1809153855,
  632256872,
  1734366342,
  3641510474,
  3779922838,
  1673510318,
  3082541272,
  384500756,
  3740837105,
  1798676758,
  3885182341,
  2863660758,
  135666874,
  3909942600,
  2236942270,
  2996105355,
  2435010214,
  4292057522,
  2909851467,
  607515394,
  3532237173,
  1706831143,
  2387969079,
  4291467742,
  2530373707,
  1897250880,
  143244237,
  4234546753,
  1577930343,
  3700560525,
  1923741841,
  1885597079,
  1133210068,
  165680867,
  3746557322,
  1569342359,
  15998415,
  1104413687,
  1209330435,
  2387763263,
  2645539532,
  1491261009,
  4264510862,
  1273065647,
  1146612801,
  1308010816,
  115748628,
  1360147220,
  3171947729,
  1941607116,
  3740473570,
  1591048032,
  2682916329,
  3754591525,
  1167974887,
  1814061643,
  2934708374,
  400741990,
  308947974,
  2874835915,
  2972849458,
  906977586,
  1698829571,
  3686007075,
  761774727,
  3926432435,
  1821622261,
  2775307958,
  1341857846,
  3400980877,
  3464198235,
  468168015,
  3988008694,
  413127011,
  3700445832,
  1882818806,
  912235549,
  745085060,
  3326105654,
  2161744894,
  1020551756,
  123289286,
  2132715736,
  1568430085,
  21512916,
  2159374665,
  191142859,
  1518503560,
  3168104590,
  3617265904,
  3917989986,
  4224905968,
  2552705383,
  520935468,
  3136372363,
  383303779,
  2393051292,
  3180665786,
  3510699099,
  4214774957,
  717996448,
  2938076464,
  3863235977,
  3741564895,
  2710357873,
  3088617465,
  2553561757,
  2954639803,
  558554375,
  4261964319,
  2399650203,
  527122425,
  1453496241,
  3209690709,
  2497009892,
  2479181767,
  1086308940,
  1984254667,
  2467983471,
  2323980491,
  841129266,
  691387730,
  627101941,
  3696226223,
  2646393987,
  1435933622,
  265821241,
  2243999082,
  3761772513,
  1443834842,
  3250278273,
  3633492693,
  2965669455,
  1311298263,
  1053575673,
  3654730339,
  1362132633,
  3039536734,
  2331162248,
  3666126674,
  4124517667,
  3105562806,
  1838546719,
  4100147206,
  1445929301,
  1415066522,
  3234744312,
  2301846342,
  1215833061,
  144392408,
  3832708222,
  3161298322,
  1519350391,
  3913904314,
  4238537734,
  2982722384,
  1528793749,
  4051243120,
  3540299679,
  3372385797,
  1413524351,
  3375425352,
  825042427,
  3391796641,
  284468402,
  883217781,
  2419072341,
  75396211,
  996373128,
  1818319134,
  691274423,
  2084851206,
  1159672996,
  3555294679,
  827906068,
  3625698683,
  55132738,
  1536940649,
  3791859705,
  3845315003,
  1655572075,
  2334226917,
  2504384780,
  797798872,
  2146912318,
  3000123328,
  9723854,
  3184102790,
  2271525822,
  2578607266,
  455001634,
  2227224515,
  1491139780,
  4037686827,
  1598734074,
  2274182541,
  4252281903,
  2517091609,
  2766404407,
  3750543273,
  3211361859,
  3401938149,
  2263960127,
  1760873811,
  614612231,
  1864164642,
  3878014336,
  1216777416,
  3208409758,
  2990949218,
  3640053079,
  3016498904,
  1663690020,
  626267511,
  1655335050,
  3584957120,
  170141030,
  647755845,
  378214983,
  1403823947,
  4152995823,
  4281237052,
  1815306761,
  997182683,
  1290335499,
  3532392882,
  6958521,
  1525197459,
  2539326818,
  1010637452,
  408968505,
  892570715,
  1538717203,
  1823292529,
  257139207,
  33085606,
  2878102226,
  3890822247,
  1085647953,
  665627177,
  2356934204,
  544573791,
  2025693054,
  21659740,
  2999577076,
  4190683186,
  4023780504,
  669749747,
  736385524,
  2193715133,
  3643596997,
  1952098956,
  178950066,
  2564384185,
  725088556,
  1820343061,
  2354357737,
  1309609592,
  2516170473,
  201994290,
  3885211562,
  1131182196,
  3513515663,
  1787445449,
  1150823302,
  641716986,
  3800431417,
  4186236291,
  2006617591,
  762714579,
  4074216077,
  3906329886,
  3506664276,
  3597042914,
  5014180,
  3865618661,
  835979894,
  1756382438,
  3607459923,
  2345675793,
  3678749456,
  2026239106,
  2540773819,
  2137674157,
  1943391421,
  888142045,
  3828850813,
  896407501,
  1202878496,
  1137268263,
  2679263553,
  1044501658,
  3436645216,
  1696928723,
  479572766,
  2317044146,
  3404152317,
  466308123,
  886670129,
  2985670415,
  2018392562,
  590928175,
  409025866,
  105772064,
  4057520866,
  1594609342,
  871857173,
  2927976188,
  1015591865,
  317395100,
  2506763977,
  1806692005,
  446694837,
  3769437831,
  1426118405,
  667204494,
  3815528217,
  1679936580,
  331666054,
  3426151993,
  1448387133,
  2173381249,
  2008144915,
  3512839132,
  1934574814,
  1603100341,
  1618050583,
  1248627106,
  3565000265,
  644489502,
  1528013874,
  733388432,
  4150695433,
  4172676156,
  568765525,
  3202144969,
  2606151211,
  1628859882,
  4103038649,
  964263580,
  905130745,
  3236343450,
  3430104938,
  2592574896,
  1033986532,
  482412738,
  3084339941,
  898714961,
  1296644875,
  299066473,
  3458616605,
  4222186522,
  2849108700,
  1949752326,
  1886617622,
  1615604263,
  589117161,
  1855189973,
  1986430993,
  2541980953,
  1244300041,
  178967564,
  4058472793,
  375960413,
  1935876964,
  2549559463,
  806387939,
  1937366349,
  1345186345,
  1904373826,
  3267750789,
  2402443871,
  2020277150,
  3752836607,
  3673034118,
  2224075428,
  1634952883,
  646318582,
  2920166816,
  4266006334,
  3516956137,
  1048727313,
  127634193,
  1587858600,
  2477363828,
  1435479739,
  4213075490,
  3767141299,
  3932381147,
  2741603792,
  3478349203,
  676346460,
  3454251806,
  1876285312,
  2386444833,
  3546366995,
  4011118808,
  1810997804,
  3789041875,
  4050410971,
  2864524074,
  1159005409
];
var rawHistoryGearHi = new Uint32Array(256);
var rawHistoryGearLo = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  rawHistoryGearHi[index] = gearWords[index * 2];
  rawHistoryGearLo[index] = gearWords[index * 2 + 1];
}
var cutMaskHi = 55552;
var cutMaskLo = 55771136;
var roll = (hi, lo, byte) => {
  const shiftedLo = lo << 1 >>> 0;
  const shiftedHi = (hi << 1 >>> 0) + (lo >>> 31) >>> 0;
  const sumLo = shiftedLo + rawHistoryGearLo[byte] >>> 0;
  const sumHi = shiftedHi + rawHistoryGearHi[byte] + (sumLo < shiftedLo ? 1 : 0) >>> 0;
  return [sumHi, sumLo];
};
function* split(bytes) {
  const value = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let start = 0;
  let hi = 0;
  let lo = 0;
  for (let index = 0; index < value.length; index++) {
    ;
    [hi, lo] = roll(hi, lo, value[index]);
    const length = index + 1 - start;
    if (length >= minChunkBytes && (length === maxChunkBytes || (hi & cutMaskHi) === 0 && (lo & cutMaskLo) === 0)) {
      yield value.subarray(start, index + 1);
      start = index + 1;
    }
  }
  if (start < value.length) yield value.subarray(start);
}
var RawHistoryCodec = class {
  find;
  insert;
  read;
  readLiteral;
  previousLiteral;
  hasChunk;
  db;
  constructor(db) {
    this.db = db;
  }
  /** A small prefix probe rejects cold candidates before the full encoding. */
  encode(bytes, position, budget = rawHistoryWriteBudget()) {
    const sampleLength = Math.min(bytes.length, sampleBytes);
    if (bytes.length < minEncodeBytes || bytes.length + sampleLength > budget.remaining)
      return void 0;
    if (!this.db.isTransaction)
      throw new Error("Raw history encoding requires a history transaction.");
    spend(budget, sampleLength);
    this.hasChunk ??= this.db.prepare(
      "SELECT 1 FROM raw_history_chunk WHERE digest = ? LIMIT 1"
    );
    const sample = /* @__PURE__ */ new Set();
    let promising = false;
    for (const part of split(bytes.subarray(0, sampleLength))) {
      const digest = (0, import_node_crypto.hash)("sha256", part, "buffer");
      const key = digest.toString("hex");
      promising ||= sample.has(key) || this.previousLiteral?.sample.has(key) === true || this.hasChunk.get(digest) !== void 0;
      sample.add(key);
    }
    if (!promising) {
      if (position !== void 0) this.previousLiteral = { position, sample };
      return void 0;
    }
    spend(budget, bytes.length);
    this.find ??= this.db.prepare(
      "SELECT id, value FROM raw_history_chunk WHERE digest = ? LIMIT 5"
    );
    this.find.setReadBigInts(true);
    const known = /* @__PURE__ */ new Map();
    const added = [];
    const chunks = [];
    let size = headerBytes;
    for (const part of split(bytes)) {
      const digest = (0, import_node_crypto.hash)("sha256", part, "buffer");
      const key = digest.toString("hex");
      let matches = known.get(key);
      if (matches === void 0) {
        matches = this.find.all(digest).map((row) => ({
          id: row["id"],
          bytes: Buffer.from(row["value"])
        }));
        known.set(key, matches);
      }
      let chunk = matches.find((candidate) => candidate.bytes.equals(part));
      if (chunk === void 0) {
        if (matches.length >= 5) return void 0;
        chunk = { bytes: part };
        matches.push(chunk);
        added.push({ digest, chunk });
        size += part.length + chunkRowOverhead;
      }
      size += idBytes;
      chunks.push(chunk);
    }
    if (size >= bytes.length) {
      const shared = this.repeatedLiteralBytes(added, budget);
      if (shared < bytes.length / 2 || size > bytes.length * 1.1) {
        if (position !== void 0) this.previousLiteral = { position, sample };
        return void 0;
      }
    }
    if (added.length > 0) {
      this.insert ??= this.db.prepare(
        "INSERT INTO raw_history_chunk (digest, value) VALUES (?, ?)"
      );
      this.insert.setReadBigInts(true);
      for (const { digest, chunk } of added)
        chunk.id = BigInt(this.insert.run(digest, chunk.bytes).lastInsertRowid);
    }
    const manifest = Buffer.allocUnsafe(headerBytes + chunks.length * idBytes);
    manifest.writeUInt32LE(bytes.length);
    (0, import_node_crypto.hash)("sha256", bytes, "buffer").copy(manifest, 4);
    for (const [index, chunk] of chunks.entries())
      manifest.writeBigUInt64LE(chunk.id, headerBytes + index * idBytes);
    return manifest;
  }
  repeatedLiteralBytes(added, budget) {
    if (this.previousLiteral === void 0) return 0;
    this.readLiteral ??= this.db.prepare(
      "SELECT value FROM history_raw WHERE position = ? AND codec = 0 AND length(value) <= ?"
    );
    const value = this.readLiteral.get(
      this.previousLiteral.position,
      budget.remaining
    )?.["value"];
    if (!(value instanceof Uint8Array) || !spend(budget, value.length)) return 0;
    const candidates = /* @__PURE__ */ new Map();
    for (const { digest, chunk } of added) {
      const key = digest.toString("hex");
      const matches = candidates.get(key) ?? [];
      matches.push(chunk.bytes);
      candidates.set(key, matches);
    }
    const seen = /* @__PURE__ */ new Set();
    let shared = 0;
    for (const part of split(value)) {
      const digest = (0, import_node_crypto.hash)("sha256", part, "hex");
      const match = candidates.get(digest)?.find((bytes) => bytes.equals(part));
      if (match === void 0 || seen.has(match)) continue;
      seen.add(match);
      shared += match.length;
    }
    return shared;
  }
  decode(bytes, codec) {
    if (codec === literalRawHistory) return bytes;
    if (codec !== chunkedRawHistory)
      throw new Error("Unknown raw history codec.");
    const manifest = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength
    );
    if (manifest.length < headerBytes + idBytes || (manifest.length - headerBytes) % idBytes !== 0)
      throw new Error("Invalid raw history chunk list.");
    const length = manifest.readUInt32LE();
    const count = (manifest.length - headerBytes) / idBytes;
    if (length < minEncodeBytes || length > maxEncodeBytes || count > Math.ceil(length / minChunkBytes))
      throw new Error("Invalid raw history chunk length.");
    this.read ??= this.db.prepare(
      "SELECT value FROM raw_history_chunk WHERE id = ? AND length(value) BETWEEN 1 AND ?"
    );
    const value = Buffer.allocUnsafe(length);
    let written = 0;
    for (let offset = headerBytes; offset < manifest.length; offset += idBytes) {
      const id = manifest.readBigUInt64LE(offset);
      if (id === 0n || id > 0x7fffffffffffffffn)
        throw new Error("Invalid raw history chunk id.");
      const chunk = this.read.get(id, maxChunkBytes)?.["value"];
      if (!(chunk instanceof Uint8Array) || chunk.length === 0 || chunk.length > maxChunkBytes || written + chunk.length > length)
        throw new Error("Missing or invalid raw history chunk.");
      value.set(chunk, written);
      written += chunk.length;
    }
    if (written !== length || !(0, import_node_crypto.hash)("sha256", value, "buffer").equals(manifest.subarray(4, headerBytes)))
      throw new Error("Raw history chunk checksum does not match.");
    return value;
  }
};

// src/host/saved-value.ts
var import_node_v8 = require("node:v8");
var marker = Buffer.from("HYPJ");
var version = 1;
var plain = 0;
var tagged = 1;
var tagKey = "$hyper";
var utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
var invalidTag = () => {
  throw new Error("Invalid portable session value tag.");
};
var restore = (value) => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(restore);
  const record = value;
  if (!Object.hasOwn(record, tagKey)) {
    for (const key of Object.keys(record)) record[key] = restore(record[key]);
    return record;
  }
  const tag = record[tagKey];
  if (!Array.isArray(tag) || tag.length !== 2 || Object.keys(record).length !== 1)
    return invalidTag();
  const [kind, data] = tag;
  switch (kind) {
    case "undefined":
      return data === null ? void 0 : invalidTag();
    case "buffer":
    case "bytes": {
      if (typeof data !== "string") return invalidTag();
      const bytes = Buffer.from(data, "base64");
      if (bytes.toString("base64") !== data) return invalidTag();
      return kind === "buffer" ? bytes : new Uint8Array(bytes);
    }
    case "map":
    case "object": {
      if (!Array.isArray(data)) return invalidTag();
      const entries = data.map((pair) => {
        if (!Array.isArray(pair) || pair.length !== 2) return invalidTag();
        if (kind === "object" && typeof pair[0] !== "string")
          return invalidTag();
        return [restore(pair[0]), restore(pair[1])];
      });
      return kind === "map" ? new Map(entries) : Object.fromEntries(entries);
    }
    case "set":
      return Array.isArray(data) ? new Set(data.map(restore)) : invalidTag();
    case "number":
      return data === "-0" || data === "NaN" || data === "Infinity" || data === "-Infinity" ? Number(data) : invalidTag();
    case "date":
      return typeof data === "number" || data === null ? new Date(data === null ? NaN : data) : invalidTag();
    case "bigint":
      return typeof data === "string" && /^-?\\d+$/.test(data) ? BigInt(data) : invalidTag();
    case "error": {
      if (!Array.isArray(data) || data.length !== 3 && data.length !== 4)
        return invalidTag();
      const [name, message, stack] = data;
      if (typeof name !== "string" || typeof message !== "string" || typeof stack !== "string" && stack !== null)
        return invalidTag();
      const result = new Error(
        message,
        data.length === 4 ? { cause: restore(data[3]) } : void 0
      );
      if (result.name !== name)
        Object.defineProperty(result, "name", {
          value: name,
          writable: true,
          configurable: true
        });
      if (stack === null) delete result.stack;
      else result.stack = stack;
      return result;
    }
    default:
      return invalidTag();
  }
};
var legacyWireVersion = (bytes) => {
  if (bytes[0] !== 255) return void 0;
  let value = 0;
  for (let index = 1; index <= 5 && index < bytes.length; index++) {
    const byte = bytes[index];
    value += (byte & 127) * 128 ** (index - 1);
    if (byte < 128) return value;
  }
  return void 0;
};
var decodeSavedValue = (bytes) => {
  if (!marker.every((byte, index) => bytes[index] === byte)) {
    try {
      return (0, import_node_v8.deserialize)(bytes);
    } catch (error) {
      const version2 = legacyWireVersion(bytes);
      if (version2 === void 0) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(\`V8 wire format \${version2}: \${reason}\`, { cause: error });
    }
  }
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [format, lane] = buffer.subarray(marker.length, marker.length + 2);
  if (format !== version || lane !== plain && lane !== tagged)
    throw new Error(
      \`Unsupported portable session value version \${String(format)} or lane \${String(lane)}.\`
    );
  const value = JSON.parse(
    utf8.decode(buffer.subarray(marker.length + 2))
  );
  return lane === plain ? value : restore(value);
};

// src/host/message-tail-worker.ts
var port = import_node_worker_threads.parentPort;
var refs = [];
var output;
var raw;
var sendBytes = (value) => {
  const encoded = Uint8Array.from((0, import_node_v82.serialize)(value));
  port.postMessage(encoded, [encoded.buffer]);
};
var next = () => {
  const batch = [];
  let size = 0;
  while (batch.length < 128 && size < chunkLength) {
    const item = output.next();
    if (item.done) {
      output = void 0;
      port.postMessage({ batch, done: true });
      return;
    }
    batch.push(item.value);
    if (typeof item.value[2] === "string") size += item.value[2].length;
  }
  port.postMessage({ batch, done: false });
};
var readFrames = ({ file, position }) => {
  const store = new import_node_sqlite.DatabaseSync(file, { readOnly: true, timeout: 1e3 });
  try {
    const saved = store.prepare("SELECT value,codec FROM history_raw WHERE position = ?").get(position);
    if (saved === void 0) throw new Error("Missing raw source row.");
    const value = saved["value"];
    return decodeSavedValue(
      saved["codec"] === 0 ? value : new RawHistoryCodec(store).decode(value, saved["codec"])
    );
  } finally {
    store.close();
  }
};
port.on("message", (input) => {
  try {
    if (input === null) {
      sendBytes(refs[0]);
      refs = [];
    } else if (Array.isArray(input)) {
      applyOperations(refs, input);
    } else if ("decode" in input) {
      output = checkpointOperations((0, import_node_v82.deserialize)(input.decode));
      next();
    } else if ("next" in input) next();
    else {
      const { file, position } = input;
      if (raw?.file !== file || raw.position !== position)
        raw = { file, position, frames: readFrames(input) };
      const saved = raw.frames[input.offset];
      const id = \`event-\${(0, import_node_crypto2.createHash)("sha256").update(\`\${input.incarnation}/raw/\${saved.key}\`).digest("hex")}\`;
      if (id !== input.entry.id) throw new Error("Raw source identity changed.");
      sendBytes({
        ...input.entry,
        at: saved.at,
        ...saved.label === void 0 ? {} : { label: saved.label },
        frame: saved.frame
      });
    }
  } catch (error) {
    port.postMessage({ error: String(error) });
  }
});
`
