// A CSI sequence (colours, cursor moves), an OSC one ended by BEL or ST (hyperlinks, titles) or a two-byte escape.
// eslint-disable-next-line no-control-regex -- escape sequences are what it matches
export const ANSI = /\x1B(?:\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[\x40-\x5A\x5C-\x5F])/g

// The text up to the first separator, or all of it.
export function upTo(text: string, separator: string): string {
  const end = text.indexOf(separator)

  return end === -1 ? text : text.slice(0, end)
}

// Printable ASCII alone, where visible column width equals UTF-16 length.
const ASCII_PRINTABLE = /^[\x20-\x7E]*$/

function suffixColumnWidth(suffix: string): number {
  if (suffix === '')
    return 0

  if (suffix === '…')
    return 1

  return ASCII_PRINTABLE.test(suffix) ? suffix.length : Bun.stringWidth(suffix)
}

export function stripAnsi(text: string): string {
  return text.includes('\x1B') ? Bun.stripANSI(text) : text
}

// The C0 controls but tab and line feed, DEL and the C1 controls: what a terminal acts on instead of drawing.
// eslint-disable-next-line no-control-regex -- control characters are what it matches
const CONTROLS = /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g

export function stripControls(text: string): string {
  return text.replace(CONTROLS, '')
}

// The text with each control character written the way `cat -v` shows it (`^[`, `^M`, `^?`, `M-^[`), so what reaches the terminal is drawn rather than run.
export function escapeControls(text: string): string {
  return text.replace(CONTROLS, (char) => {
    const code = char.charCodeAt(0)

    if (code === 0x7F)
      return '^?'

    return code < 0x80 ? `^${String.fromCharCode(code + 0x40)}` : `M-^${String.fromCharCode(code - 0x40)}`
  })
}

// Edit distance between two names, for pointing a mistyped name at the one meant; two neighbours typed swapped count as one edit.
export function distance(a: string, b: string): number {
  const left = [...a]
  const right = [...b]
  const cols = right.length + 1
  let before = new Int32Array(cols)
  let previous = new Int32Array(cols)

  for (let j = 0; j < cols; j++)
    previous[j] = j

  for (let i = 0; i < left.length; i++) {
    const x = left[i]!
    const current = new Int32Array(cols)

    current[0] = i + 1

    for (let j = 0; j < right.length; j++) {
      const y = right[j]!
      let cost = Math.min(previous[j + 1]! + 1, current[j]! + 1, previous[j]! + (x === y ? 0 : 1))

      if (i > 0 && j > 0 && x === right[j - 1] && left[i - 1] === y)
        cost = Math.min(cost, before[j - 1]! + 1)

      current[j + 1] = cost
    }

    before = previous
    previous = current
  }

  return previous[right.length] ?? 0
}

// A name the typed one starts, else one within two edits (one for a name under four letters).
export function closest(name: string, names: string[]): string | undefined {
  const started = names.find(known => known.startsWith(name))

  if (started !== undefined)
    return started

  const [best] = names.map(known => ({ known, far: distance(name, known) })).sort((a, b) => a.far - b.far)

  return best !== undefined && best.far <= (name.length < 4 ? 1 : 2) ? best.known : undefined
}

// Prose broken at spaces into lines at most `width` columns wide, escapes and wide characters measured as drawn; a word wider than that keeps a line to itself, whole.
export function wrapToWidth(text: string, width: number): string[] {
  if (text === '')
    return []

  const lines: string[] = []
  let current = ''
  let currentWidth = 0
  let start = 0
  const length = text.length

  while (start <= length) {
    let end = text.indexOf(' ', start)

    if (end === -1)
      end = length

    const word = text.slice(start, end)
    const wordWidth = ASCII_PRINTABLE.test(word) ? word.length : Bun.stringWidth(word)

    if (current !== '' && currentWidth + 1 + wordWidth > width) {
      lines.push(current)
      current = word
      currentWidth = wordWidth
    }
    else if (current === '') {
      current = word
      currentWidth = wordWidth
    }
    else {
      current = `${current} ${word}`
      currentWidth += 1 + wordWidth
    }

    start = end + 1
  }

  return current === '' ? lines : [...lines, current]
}

// The line cut to `width` columns of visible text, its escapes kept whole, and styles and links ended after a cut so none runs into the next cell or line.
export function cutToWidth(line: string, width: number, suffix = ''): string {
  if (ASCII_PRINTABLE.test(line)) {
    return line.length <= width ? line : `${line.slice(0, Math.max(0, width - suffixColumnWidth(suffix)))}${suffix}`
  }

  if (Bun.stringWidth(line) <= width)
    return line

  const room = Math.max(0, width - suffixColumnWidth(suffix))

  return `${Bun.sliceAnsi(line, 0, room)}${suffix}`
}
