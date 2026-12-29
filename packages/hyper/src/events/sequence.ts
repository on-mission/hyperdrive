/** Positions use a 24-bit slot for the outputs released by each saved row. */
export const sequenceStride = 2 ** 24

export const entrySequence = (
  row: number,
  index: number
): number | undefined => {
  const position = row * sequenceStride + index
  return index < sequenceStride && Number.isSafeInteger(position)
    ? position
    : undefined
}
