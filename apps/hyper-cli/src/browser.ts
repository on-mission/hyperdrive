import { spawnSync } from 'node:child_process'
import { HyperFailure, hostValue } from '@on-mission/hyperdrive'

// Any control character: C0, DEL and C1, everything `cleanLine` strips. The
// URL parser silently drops some of them (tab, newline, leading C0), so a
// link holding one would print as one address and open as another.
const controlCharacter = /\p{Cc}/u

/**
 * Refuses a link that holds a control character, so the link Hyper prints is
 * byte for byte the link it opens. Call it before the link is shown.
 */
export const refuseControlCharacters = (url: string): void => {
  if (controlCharacter.test(url)) {
    throw new HyperFailure(
      'invalid-request',
      'Only a web address can be opened.'
    )
  }
}

/** Opens a web address in the user's browser. */
export const openUrl = (url: string): void => {
  const opener = hostValue({
    macos: '/usr/bin/open',
    linux: null,
    windows: null
  })
  if (opener === null) {
    throw new HyperFailure('other', 'Not supported on this platform yet.')
  }
  refuseControlCharacters(url)
  const parsed = (() => {
    try {
      return new URL(url)
    } catch (error) {
      throw new HyperFailure(
        'invalid-request',
        'The address could not be opened.',
        { cause: error }
      )
    }
  })()
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HyperFailure(
      'invalid-request',
      'Only a web address can be opened.'
    )
  }
  const result = spawnSync(opener, [url], { stdio: 'ignore' })
  if (result.status !== 0) {
    throw new HyperFailure('other', 'The browser could not be opened.', {
      cause: result.error
    })
  }
}
