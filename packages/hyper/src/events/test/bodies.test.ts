import { describe, expect, test } from 'vitest'
import { ImageBody, Patch } from '../bodies.js'

describe('Patch.store', () => {
  test('omits a diff that contains a NUL and keeps text whole', () => {
    expect(Patch.store('diff --git a/a b/a\n\0')).toBeNull()
    expect(Patch.store('diff --git a/a b/a\n')).toBe('diff --git a/a b/a\n')
  })
})

describe('ImageBody.isCanonical', () => {
  test('accepts canonical base64 above the former image size limit', () => {
    expect(ImageBody.isCanonical('A'.repeat(1_333_340))).toBe(true)
  })

  test('rejects a length that is not a quantum and padding in the middle', () => {
    expect(ImageBody.isCanonical('AAA')).toBe(false)
    expect(ImageBody.isCanonical('AA=A')).toBe(false)
    expect(ImageBody.isCanonical('AAAA')).toBe(true)
  })

  test('requires zero unused bits in padded base64', () => {
    expect(ImageBody.isCanonical('AA==')).toBe(true)
    expect(ImageBody.isCanonical('AB==')).toBe(false)
    expect(ImageBody.isCanonical('AAA=')).toBe(true)
    expect(ImageBody.isCanonical('AAB=')).toBe(false)
  })
})

describe('Patch.quotePath', () => {
  test('quotes every path, and octal-escapes a control', () => {
    expect(Patch.quotePath('src/a.ts')).toBe('"src/a.ts"')
    expect(Patch.quotePath('src/a b.ts')).toBe('"src/a b.ts"')
    expect(Patch.quotePath('a"b')).toBe('"a\\"b"')
    expect(Patch.quotePath('a\\b')).toBe('"a\\\\b"')
    expect(Patch.quotePath('a\u0001b')).toBe('"a\\001b"')
    expect(Patch.quotePath('a\u007fb')).toBe('"a\\177b"')
  })
})
