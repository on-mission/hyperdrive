// Compile-time only: each copy in ../sdk-types.ts must be identical to the
// installed SDK's type. A drift is a type-check error here, including an
// optional property added or removed at any depth.
import type * as Sdk from '@anthropic-ai/claude-agent-sdk'
import type * as Copy from '../sdk-types.js'

// Identical types, compared deeply: a property's presence, optionality and
// readonly-ness count at every level, which mutual assignability ignores.
type Exact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false
const exact = <T extends true>(): T | undefined => undefined

exact<Exact<Copy.SDKAssistantMessageError, Sdk.SDKAssistantMessageError>>()
exact<Exact<Copy.PermissionUpdate, Sdk.PermissionUpdate>>()
exact<Exact<Copy.PermissionRuleValue, Sdk.PermissionRuleValue>>()
exact<Exact<Copy.TerminalReason, Sdk.TerminalReason>>()
exact<
  Exact<
    Copy.SDKResultSuccessFields,
    Pick<
      Sdk.SDKResultSuccess,
      'subtype' | 'is_error' | 'terminal_reason' | 'api_error_status' | 'result'
    >
  >
>()
exact<
  Exact<
    Copy.SDKResultErrorFields,
    Pick<Sdk.SDKResultError, 'subtype' | 'is_error' | 'terminal_reason'>
  >
>()
