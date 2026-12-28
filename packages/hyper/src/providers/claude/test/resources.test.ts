import { describe, expect, test } from 'vitest'
import { resourcesOf } from '../resources.js'

describe('resourcesOf', () => {
  test('maps camelCase resourceLinks and not the notification key', () => {
    expect(
      resourcesOf({
        resourceLinks: [
          {
            uri: 'file:///a',
            name: 'a',
            title: 'A',
            mimeType: 'text/plain'
          }
        ],
        resource_links: [{ uri: 'file:///late', name: 'late' }]
      })
    ).toEqual([
      {
        uri: 'file:///a',
        name: 'a',
        title: 'A',
        mediaType: 'text/plain'
      }
    ])
  })
})
