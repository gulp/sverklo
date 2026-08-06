export interface ShellGuardDecision {
  allowed: boolean
  reasonCode?: 'DIRECT_BEADS_MUTATION'
  message?: string
}

/**
 * Detect direct Beads mutations in a shell command.
 *
 * This is deliberately a fail-closed lexical guard, not a shell interpreter.
 * Quoted text is masked before matching, while command boundaries and command
 * substitutions remain visible. Ambiguous shell syntax should be rejected by
 * the caller before execution rather than treated as an approved mutation.
 */
export function inspectShellCommand (command: string): ShellGuardDecision {
  const unquoted = maskQuotedText(command)
  const mutation = /(?:^|[;&|()\n`])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+)\s+)*(?:(?:command|env)\s+)*(?:[^\s;&|()]+\/)?(?:br|bd)\b\s+(?:(?:--[^\s]+)\s+)*(?:update|close|dep\s+(?:add|remove))\b/.exec(unquoted)
  if (mutation != null) {
    return {
      allowed: false,
      reasonCode: 'DIRECT_BEADS_MUTATION',
      message: 'Direct Beads mutations must use the model-aware broker.',
    }
  }
  return { allowed: true }
}

function maskQuotedText (command: string): string {
  let result = ''
  let quote: "'" | '"' | undefined
  let escaped = false
  for (const char of command) {
    if (escaped) {
      result += ' '
      escaped = false
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = undefined
      result += ' '
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      result += ' '
      continue
    }
    if (char === '\\') {
      result += ' '
      escaped = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      result += ' '
      continue
    }
    result += char
  }
  return result
}
