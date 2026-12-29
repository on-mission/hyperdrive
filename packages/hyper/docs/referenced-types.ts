/**
 * Types that appear in the API but that no entry point exports by name. They
 * are listed so the reference is complete.
 *
 * @module referenced-types
 */

export type { ServedManager } from '../src/endpoint/server.js'
export type { NamedModel } from '../src/events/model-name.js'
export type { BuiltInProvider } from '../src/providers/contract.js'
export type { ImmediateInstall } from '../src/providers/setup.js'
