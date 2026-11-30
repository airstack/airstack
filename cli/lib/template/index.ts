/**
 * template — airstack's template renderer (replaces Handlebars; same .hbs syntax, same output).
 *
 * Supported (see docs/TEMPLATES.md):
 *   {{a.b.c}}  {{this}}  {{this.x}}  {{@key}} {{@index}} {{@first}} {{@last}}   values (raw, no HTML escaping)
 *   {{{a.b}}}  {{&a.b}}                                                       raw insert (same as {{a.b}})
 *   {{#if p}} … {{else}} … {{/if}}   {{#unless p}} … {{/unless}}               optional blocks
 *   {{#each p}} … {{else}} … {{/each}}                                         arrays and objects
 *   {{!-- comment --}}  {{! comment }}                                         comments
 *   {{~ … ~}}                                                                  whitespace control
 *
 * Output matches Handlebars 4 (noEscape) byte for byte, including its "standalone line" rule: a
 * line that holds only a block tag, {{else}} or a comment is removed with its newline. The
 * whitespace pass below is a port of Handlebars' WhitespaceControl.
 *
 * Anything else (helpers, partials, ../, else if, block params, \{{ escapes) is a TemplateError
 * with the line: the renderer never guesses. Only own properties are read (no prototype access).
 */

export class TemplateError extends Error {
  constructor(message: string, readonly line: number, readonly template?: string) {
    super(`${template ? `${template}: ` : ''}line ${line}: ${message}`)
    this.name = 'TemplateError'
  }
}

type Strip = { open: boolean; close: boolean }
type Path = { data: boolean; parts: string[]; original: string }
interface Content { type: 'content'; original: string; value: string; leftStripped?: boolean; rightStripped?: boolean }
interface Mustache { type: 'mustache'; path: Path; strip: Strip }
interface Comment { type: 'comment'; strip: Strip }
interface Block {
  type: 'block'; helper: 'if' | 'unless' | 'each'; param: Path; line: number
  program: Program; inverse?: Program; openStrip: Strip; inverseStrip?: Strip; closeStrip: Strip
}
type Node = Content | Mustache | Comment | Block
interface Program { body: Node[] }

// ---------- parse ----------

const SEG = /^[A-Za-z0-9_$-]+$/
const BUILTIN_HELPERS = new Set(['if', 'unless', 'each', 'with', 'log', 'lookup', 'helperMissing', 'blockHelperMissing'])

function parsePath(s: string, line: number, name?: string): Path {
  const bad = () => new TemplateError(`unsupported expression '${s}' (use a dot path like a.b.c, this, this.x or @key)`, line, name)
  if (s === 'this' || s === '.') return { data: false, parts: [], original: s }
  if (s.startsWith('@')) {
    const k = s.slice(1)
    if (!['key', 'index', 'first', 'last'].includes(k)) throw bad()
    return { data: true, parts: [k], original: s }
  }
  let rest = s
  if (rest.startsWith('this.')) rest = rest.slice(5)
  const parts = rest.split('.')
  if (!parts.every((p) => SEG.test(p))) throw bad()
  return { data: false, parts, original: s }
}

type Tag =
  | { kind: 'content'; text: string }
  | { kind: 'mustache'; path: Path; strip: Strip; line: number }
  | { kind: 'comment'; strip: Strip }
  | { kind: 'open'; helper: Block['helper']; param: Path; strip: Strip; line: number }
  | { kind: 'else'; strip: Strip; line: number }
  | { kind: 'close'; helper: string; strip: Strip; line: number }

function tokenize(src: string, name?: string): Tag[] {
  const tags: Tag[] = []
  let pos = 0
  let lineN = 1, lineScan = 0
  const lineAt = (i: number) => { for (; lineScan < i; lineScan++) if (src.charCodeAt(lineScan) === 10) lineN++; return lineN }
  while (pos < src.length) {
    const at = src.indexOf('{{', pos)
    if (at === -1) { tags.push({ kind: 'content', text: src.slice(pos) }); break }
    const line = lineAt(at)
    if (at > 0 && src[at - 1] === '\\') throw new TemplateError('escaped mustache (\\{{) is not supported', line, name)
    if (at > pos) tags.push({ kind: 'content', text: src.slice(pos, at) })
    let i = at + 2
    const openTilde = src[i] === '~'
    if (openTilde) i++

    // comments
    if (src[i] === '!') {
      const long = src.startsWith('--', i + 1)
      const endMark = long ? '--' : ''
      let end = -1
      let closeTilde = false
      for (let k = i + 1; k < src.length; k++) {
        if (src.startsWith(`${endMark}}}`, k)) { end = k + endMark.length + 2; break }
        if (src.startsWith(`${endMark}~}}`, k)) { end = k + endMark.length + 3; closeTilde = true; break }
      }
      if (end === -1) throw new TemplateError('unclosed comment', line, name)
      tags.push({ kind: 'comment', strip: { open: openTilde, close: closeTilde } })
      pos = end
      continue
    }

    // raw {{{x}}}
    if (src[i] === '{') {
      const end = src.indexOf('}}}', i)
      const inner = end === -1 ? '' : src.slice(i + 1, end)
      if (end === -1 || /[{}]/.test(inner)) throw new TemplateError("unclosed '{{{' (write {{{a.b}}})", line, name)
      if (openTilde || inner.includes('~')) throw new TemplateError("'~' is not supported with {{{ }}}: use {{~a.b~}}", line, name)
      tags.push({ kind: 'mustache', path: parseExpr(inner.trim(), line, name), strip: { open: false, close: false }, line })
      pos = end + 3
      continue
    }

    const end = src.indexOf('}}', i)
    if (end === -1) throw new TemplateError("unclosed '{{'", line, name)
    let inner = src.slice(i, end)
    let closeTilde = false
    if (inner.endsWith('~')) { closeTilde = true; inner = inner.slice(0, -1) }
    const strip = { open: openTilde, close: closeTilde }
    pos = end + 2
    const body = inner.trim()
    if (body === 'else' || body === '^') { tags.push({ kind: 'else', strip, line }); continue }
    const sigil = body[0]
    if (sigil === '#') {
      const words = body.slice(1).trim().split(/\s+/)
      const helper = words[0]
      if (helper !== 'if' && helper !== 'unless' && helper !== 'each') {
        throw new TemplateError(`unsupported block '{{#${words.join(' ')}}}' (use #if, #unless or #each)`, line, name)
      }
      if (words.length !== 2) throw new TemplateError(`{{#${helper}}} takes exactly one value: {{#${helper} a.b}}`, line, name)
      tags.push({ kind: 'open', helper, param: parsePath(words[1], line, name), strip, line })
      continue
    }
    if (sigil === '/') { tags.push({ kind: 'close', helper: body.slice(1).trim(), strip, line }); continue }
    if (sigil === '&') { tags.push({ kind: 'mustache', path: parseExpr(body.slice(1).trim(), line, name), strip, line }); continue }
    if (sigil === '^') throw new TemplateError(`inverse block '{{${body}}}' is not supported (use {{#unless}})`, line, name)
    if (sigil === '>') throw new TemplateError(`partials ('{{${body}}}') are not supported`, line, name)
    if (body.startsWith('else ')) throw new TemplateError(`'{{${body}}}' is not supported (nest an {{#if}} inside {{else}})`, line, name)
    tags.push({ kind: 'mustache', path: parseExpr(body, line, name), strip, line })
  }
  return tags
}

/** A value expression: one path, no helper call. */
function parseExpr(s: string, line: number, name?: string): Path {
  if (s === '') throw new TemplateError('empty {{}}', line, name)
  if (/\s/.test(s)) throw new TemplateError(`helpers are not supported: '{{${s}}}'`, line, name)
  if (BUILTIN_HELPERS.has(s)) throw new TemplateError(`'{{${s}}}' is a Handlebars helper name, not a value`, line, name)
  return parsePath(s, line, name)
}

function parse(src: string, name?: string): Program {
  const tags = tokenize(src, name)
  let i = 0
  const parseProgram = (until: Tag['kind'][]): Program => {
    const body: Node[] = []
    while (i < tags.length && !until.includes(tags[i].kind)) {
      const t = tags[i++]
      switch (t.kind) {
        case 'content': body.push({ type: 'content', original: t.text, value: t.text }); break
        case 'mustache': body.push({ type: 'mustache', path: t.path, strip: t.strip }); break
        case 'comment': body.push({ type: 'comment', strip: t.strip }); break
        case 'else': throw new TemplateError('{{else}} outside a block', t.line, name)
        case 'close': throw new TemplateError(`{{/${t.helper}}} without a matching open block`, t.line, name)
        case 'open': {
          const program = parseProgram(['else', 'close'])
          let inverse: Program | undefined
          let inverseStrip: Strip | undefined
          if (tags[i]?.kind === 'else') {
            inverseStrip = (tags[i] as Extract<Tag, { kind: 'else' }>).strip
            i++
            inverse = parseProgram(['else', 'close'])
            if (tags[i]?.kind === 'else') throw new TemplateError(`second {{else}} in {{#${t.helper}}}`, (tags[i] as { line: number }).line, name)
          }
          const close = tags[i]
          if (!close || close.kind !== 'close') throw new TemplateError(`{{#${t.helper}}} is not closed (add {{/${t.helper}}})`, t.line, name)
          if (close.helper !== t.helper) throw new TemplateError(`{{#${t.helper}}} (line ${t.line}) is closed by {{/${close.helper}}}`, close.line, name)
          i++
          body.push({ type: 'block', helper: t.helper, param: t.param, line: t.line, program, inverse, openStrip: t.strip, inverseStrip, closeStrip: close.strip })
          break
        }
      }
    }
    return { body }
  }
  const root = parseProgram([])
  return root
}

// ---------- whitespace (port of Handlebars' WhitespaceControl) ----------

interface StripInfo { open?: boolean; close?: boolean; openStandalone?: boolean; closeStandalone?: boolean; inlineStandalone?: boolean }

function isPrevWhitespace(body: Node[], i: number | undefined, isRoot?: boolean): boolean | undefined {
  if (i === undefined) i = body.length
  const prev = body[i - 1], sibling = body[i - 2]
  if (!prev) return isRoot
  if (prev.type === 'content') return (sibling || !isRoot ? /\r?\n\s*?$/ : /(^|\r?\n)\s*?$/).test(prev.original)
  return undefined
}

function isNextWhitespace(body: Node[], i: number | undefined, isRoot?: boolean): boolean | undefined {
  if (i === undefined) i = -1
  const next = body[i + 1], sibling = body[i + 2]
  if (!next) return isRoot
  if (next.type === 'content') return (sibling || !isRoot ? /^\s*?\r?\n/ : /^\s*?(\r?\n|$)/).test(next.original)
  return undefined
}

function omitRight(body: Node[], i?: number, multiple?: boolean): void {
  const current = body[i == null ? 0 : i + 1]
  if (!current || current.type !== 'content' || (!multiple && current.rightStripped)) return
  const original = current.value
  current.value = current.value.replace(multiple ? /^\s+/ : /^[ \t]*\r?\n?/, '')
  current.rightStripped = current.value !== original
}

function omitLeft(body: Node[], i?: number, multiple?: boolean): boolean | undefined {
  const current = body[i == null ? body.length - 1 : i - 1]
  if (!current || current.type !== 'content' || (!multiple && current.leftStripped)) return undefined
  const original = current.value
  current.value = current.value.replace(multiple ? /\s+$/ : /[ \t]+$/, '')
  current.leftStripped = current.value !== original
  return current.leftStripped
}

function whitespace(root: Program): void {
  let rootSeen = false
  const visitProgram = (program: Program): void => {
    const isRoot = !rootSeen
    rootSeen = true
    const body = program.body
    for (let i = 0, l = body.length; i < l; i++) {
      const current = body[i]
      const strip = visitNode(current)
      if (!strip) continue
      const prevWs = isPrevWhitespace(body, i, isRoot)
      const nextWs = isNextWhitespace(body, i, isRoot)
      const openStandalone = strip.openStandalone && prevWs
      const closeStandalone = strip.closeStandalone && nextWs
      const inlineStandalone = strip.inlineStandalone && prevWs && nextWs
      if (strip.close) omitRight(body, i, true)
      if (strip.open) omitLeft(body, i, true)
      if (inlineStandalone) { omitRight(body, i); omitLeft(body, i) }
      if (openStandalone && current.type === 'block') {
        omitRight(current.program.body)
        omitLeft(body, i)
      }
      if (closeStandalone && current.type === 'block') {
        omitRight(body, i)
        omitLeft((current.inverse ?? current.program).body)
      }
    }
  }
  const visitNode = (n: Node): StripInfo | undefined => {
    if (n.type === 'content') return undefined
    if (n.type === 'mustache') return n.strip
    if (n.type === 'comment') return { inlineStandalone: true, open: n.strip.open, close: n.strip.close }
    visitProgram(n.program)
    if (n.inverse) visitProgram(n.inverse)
    const program = n.program
    const inverse = n.inverse
    const strip: StripInfo = {
      open: n.openStrip.open,
      close: n.closeStrip.close,
      openStandalone: isNextWhitespace(program.body, undefined),
      closeStandalone: isPrevWhitespace((inverse ?? program).body, undefined),
    }
    if (n.openStrip.close) omitRight(program.body, undefined, true)
    if (inverse) {
      const inverseStrip = n.inverseStrip!
      if (inverseStrip.open) omitLeft(program.body, undefined, true)
      if (inverseStrip.close) omitRight(inverse.body, undefined, true)
      if (n.closeStrip.open) omitLeft(inverse.body, undefined, true)
      if (isPrevWhitespace(program.body, undefined) && isNextWhitespace(inverse.body, undefined)) {
        omitLeft(program.body)
        omitRight(inverse.body)
      }
    } else if (n.closeStrip.open) {
      omitLeft(program.body, undefined, true)
    }
    return strip
  }
  visitProgram(root)
}

// ---------- render ----------

type Data = { key?: unknown; index?: number; first?: boolean; last?: boolean }

/** Own properties only, like Handlebars' default prototype-access rules. */
function prop(obj: unknown, k: string): unknown {
  if (obj == null) return undefined
  const v = (obj as Record<string, unknown>)[k]
  if (v == null) return v
  return Object.prototype.hasOwnProperty.call(obj, k) ? v : undefined
}

function resolve(path: Path, ctx: unknown, data: Data): unknown {
  if (path.data) return data[path.parts[0] as keyof Data]
  let v = ctx
  for (const p of path.parts) {
    if (v == null) return v
    v = prop(v, p)
  }
  return v
}

/** Handlebars' #if test: false, null, undefined, '', 0, NaN and [] are false. */
const isFalsy = (v: unknown) => !v || (Array.isArray(v) && v.length === 0)

function run(program: Program, ctx: unknown, data: Data): string {
  let out = ''
  for (const n of program.body) {
    switch (n.type) {
      case 'content': out += n.value; break
      case 'comment': break
      case 'mustache': {
        const v = resolve(n.path, ctx, data)
        if (v != null) out += v
        break
      }
      case 'block': {
        const v = resolve(n.param, ctx, data)
        if (n.helper === 'if' || n.helper === 'unless') {
          const yes = (n.helper === 'if') !== isFalsy(v)
          const p = yes ? n.program : n.inverse
          if (p) out += run(p, ctx, data)
          break
        }
        // each
        let count = 0
        if (v && typeof v === 'object') {
          const iter = (key: unknown, index: number, item: unknown, last: boolean) => {
            out += run(n.program, item, { ...data, key, index, first: index === 0, last })
            count++
          }
          if (Array.isArray(v)) {
            for (let j = 0; j < v.length; j++) if (j in v) iter(j, j, v[j], j === v.length - 1)
          } else if (typeof (v as Iterable<unknown>)[Symbol.iterator] === 'function') {
            const items = [...(v as Iterable<unknown>)]
            items.forEach((item, j) => iter(j, j, item, j === items.length - 1))
          } else {
            const keys = Object.keys(v)
            keys.forEach((k, j) => iter(k, j, (v as Record<string, unknown>)[k], j === keys.length - 1))
          }
        }
        if (count === 0 && n.inverse) out += run(n.inverse, ctx, data)
        break
      }
    }
  }
  return out
}

export type Template = (ctx: unknown) => string

/** Parse once (throws TemplateError on unsupported syntax), render many times. */
export function compileTemplate(src: string, name?: string): Template {
  const program = parse(src, name)
  whitespace(program)
  return (ctx) => run(program, ctx, {})
}

export function renderTemplate(src: string, ctx: unknown, name?: string): string {
  return compileTemplate(src, name)(ctx)
}
