/** Resolve the ID from the tool list in force when a call was admitted. */
export const toolIdFor = (
  tools: readonly { readonly name: string; readonly id?: string }[],
  name: string
): string | undefined => {
  const tool = tools.find(item => item.name === name)
  return tool === undefined ? undefined : (tool.id ?? tool.name)
}
