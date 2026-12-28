const shellPath = String.raw`\/(?:bin|usr\/bin)\/(?:zsh|bash|sh)`
const shellArgv = new RegExp(`^${shellPath}$`)
const shellCommand = new RegExp(`^${shellPath} -lc ([\\s\\S]*)$`)
// The shell reads a script that starts with `-` or `+` as more options, so
// it is never what runs: such a command is shown as Codex sent it.
const optionLike = /^[-+]/
// A bare word passes through a POSIX quoter unquoted only when it uses these
// characters; it must also not start with one that zsh expands there
// (`=` is equals expansion, `%` a job, `-`/`+` an option).
const bareWord = /^[A-Za-z0-9_./][A-Za-z0-9_@%+=:,./-]*$/

export const shellScript = (command: string | string[]): string | null => {
  if (Array.isArray(command)) {
    if (
      command.length !== 3 ||
      !shellArgv.test(command[0] ?? '') ||
      command[1] !== '-lc'
    )
      return null
    const script = command[2] ?? ''
    return script === '' || optionLike.test(script) ? null : script
  }
  const wrapper = shellCommand.exec(command)
  if (wrapper === null) return command || null
  const argument = wrapper[1] ?? ''
  const quoted = /^'([^']*)'$/.exec(argument)
  if (quoted?.[1]) return optionLike.test(quoted[1]) ? command : quoted[1]
  return bareWord.test(argument) ? argument : command
}
