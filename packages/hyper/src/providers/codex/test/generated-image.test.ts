import { expect, test } from 'vitest'
import { generatedImage } from '../unified.js'

/** The fields of a live 0.177.4 `imageGeneration` completion (2026-12-24), bytes shortened. */
test("a generated image carries the saved path and the frame's bytes", () => {
  expect(
    generatedImage({
      status: 'completed',
      savedPath: '/home/.codex/generated_images/t/exec-1.png',
      revisedPrompt: 'A green square.',
      result: 'iVBORw0KGgo=',
      failure: null
    })
  ).toEqual({
    status: 'completed',
    image: {
      path: '/home/.codex/generated_images/t/exec-1.png',
      data: 'iVBORw0KGgo=',
      prompt: 'A green square.'
    }
  })
})
