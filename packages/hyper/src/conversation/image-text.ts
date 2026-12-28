import type { ImageRef } from '../events/schema.js'

/** Render references without embedding image data into generated text. */
export const withImageReferences = (
  text: string,
  images?: readonly ImageRef[]
) => {
  const labels = (images ?? []).flatMap(image => {
    const reference = image.path ?? image.url
    return reference === undefined ? [] : [`[image: ${reference}]`]
  })
  const count = (images?.length ?? 0) - labels.length
  if (count > 0) labels.push(`[${count} ${count === 1 ? 'image' : 'images'}]`)
  return [text, ...labels].filter(Boolean).join(' ')
}
