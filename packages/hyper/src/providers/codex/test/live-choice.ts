/** Live tests select only a non-persistent protocol decision. */
export function liveApproval(
  subject: unknown,
  preferSession = false
): { id: string; decision: 'accept' | 'acceptForSession' } | null {
  if (subject === null || typeof subject !== 'object') return null
  const request = Reflect.get(subject, 'request')
  const choices = Reflect.get(subject, 'choices')
  if (
    request === null ||
    typeof request !== 'object' ||
    !Array.isArray(choices)
  )
    return null
  const params = Reflect.get(request, 'params')
  if (params === null || typeof params !== 'object') return null
  const decisions = Reflect.get(params, 'availableDecisions')
  if (!Array.isArray(decisions)) return null
  const decision =
    preferSession && decisions.includes('acceptForSession')
      ? 'acceptForSession'
      : 'accept'
  const index = decisions.indexOf(decision)
  const choice = choices[index]
  return index >= 0 &&
    choice !== null &&
    typeof choice === 'object' &&
    typeof choice.id === 'string'
    ? { id: choice.id, decision }
    : null
}
