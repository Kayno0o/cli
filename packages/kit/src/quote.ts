const SAFE_WORD = /^[\w@%+=:,./-]+$/

// The same as shell.ts's, which the Claude Code mods vendor whole and so cannot import it from here; this copy spares the kit's index the shell parser.
// A word as a POSIX shell or zsh reads it back unchanged: left bare when it holds nothing the shell would act on (zsh expands a leading `=`), else single-quoted.
export function shellQuote(word: string): string {
  return SAFE_WORD.test(word) && !word.startsWith('=') ? word : `'${word.replaceAll('\'', '\'\\\'\'')}'`
}
