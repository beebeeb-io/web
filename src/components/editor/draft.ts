// What is typed in the editor, what of it is saved, and how the file writes its lines.

/** A save counts only for the text it sent: what is typed while it is on its way stays unsaved. */
export class Draft {
  text: string
  saved: string
  constructor(text: string) {
    this.text = text
    this.saved = text
  }
  get dirty(): boolean {
    return this.text !== this.saved
  }
}

/** Whether the file starts with a byte order mark, and what ends its lines. */
export interface TextForm {
  bom: boolean
  newline: '\n' | '\r\n' | '\r'
}

/** The text as the editor holds it (lines end with \n, no mark), and the form to write it back in. */
export function readText(bytes: Uint8Array): { text: string; form: TextForm } {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const raw = new TextDecoder('utf-8').decode(bytes) // leaves the mark out
  const crlf = raw.match(/\r\n/g)?.length ?? 0
  const cr = (raw.match(/\r/g)?.length ?? 0) - crlf
  const lf = (raw.match(/\n/g)?.length ?? 0) - crlf
  const newline = crlf > 0 && crlf >= lf && crlf >= cr ? '\r\n' : cr > lf ? '\r' : '\n'
  return { text: raw.replace(/\r\n?/g, '\n'), form: { bom, newline } }
}

/** The text in the form of the file. A file with mixed line ends gets the one it had most of. */
export function writeText(text: string, form: TextForm): string {
  const body = form.newline === '\n' ? text : text.replace(/\n/g, form.newline)
  return form.bom ? '\uFEFF' + body : body
}
