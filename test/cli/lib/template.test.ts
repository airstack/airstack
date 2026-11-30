import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compileTemplate, renderTemplate, TemplateError } from '../../../cli/lib/template/index.js'
import { CONTEXTS, hbsFiles, templateSources } from '../../fixtures/template-golden/cases.js'

const golden = JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures/template-golden/golden.json'), 'utf8')) as Record<string, string>

describe('template renderer: Handlebars golden output', () => {
  const sources = templateSources()
  for (const key of Object.keys(golden)) {
    const [name, ctx] = key.split(' @ ')
    it(key, () => {
      expect(sources[name], `template ${name} is gone: update golden.json`).toBeDefined()
      expect(renderTemplate(sources[name], CONTEXTS[ctx])).toBe(golden[key])
    })
  }

  it('every .hbs file in the repo parses', () => {
    for (const f of hbsFiles()) expect(() => compileTemplate(sources[f], f), f).not.toThrow()
  })
})

describe('template renderer: semantics', () => {
  const r = (src: string, ctx: unknown = {}) => renderTemplate(src, ctx)

  it('values by dot path, raw (no HTML escaping), missing = empty', () => {
    expect(r('{{a.b}}|{{{a.b}}}|{{&a.b}}|{{a.x.y}}|{{none}}', { a: { b: '<&">' } })).toBe('<&">|<&">|<&">||')
  })

  it('false and 0 print; null and undefined do not', () => {
    expect(r('{{f}} {{z}} {{n}} {{u}}', { f: false, z: 0, n: null })).toBe('false 0  ')
  })

  it('#if is false for false, null, "", 0, []; true for {} and "0"', () => {
    const t = '{{#if v}}y{{else}}n{{/if}}'
    expect([false, null, '', 0, [], undefined].map((v) => r(t, { v })).join('')).toBe('nnnnnn')
    expect([{}, '0', [0], true, 'x'].map((v) => r(t, { v })).join('')).toBe('yyyyy')
    expect(r('{{#unless v}}u{{/unless}}', { v: [] })).toBe('u')
  })

  it('#each over arrays and objects, with @key @index @first @last, and {{else}} when empty', () => {
    expect(r('{{#each l}}{{@index}}:{{this}}{{#if @last}}.{{else}},{{/if}}{{/each}}', { l: ['a', 'b'] })).toBe('0:a,1:b.')
    expect(r('{{#each o}}{{@key}}={{this.v}};{{/each}}', { o: { x: { v: 1 }, y: { v: 2 } } })).toBe('x=1;y=2;')
    expect(r('{{#each l}}x{{else}}none{{/each}}', { l: [] })).toBe('none')
    expect(r('{{#each l}}x{{else}}none{{/each}}', { l: 'str' })).toBe('none')
  })

  it('a line with only a block tag or comment is removed with its newline', () => {
    expect(r('a\n  {{#if v}}\n  b\n  {{/if}}\n{{!-- c --}}\nc\n', { v: 1 })).toBe('a\n  b\nc\n')
  })

  it('~ strips whitespace on that side', () => {
    expect(r('a  {{~v~}}  b', { v: 'X' })).toBe('aXb')
  })

  it('reads only own properties (no prototype access)', () => {
    expect(r('{{constructor}}|{{a.toString}}|{{__proto__}}|{{s.length}}', { a: {}, s: 'abc' })).toBe('|||3')
  })
})

describe('template renderer: unsupported syntax fails with the line', () => {
  const fails = (src: string, re: RegExp, line: number) => {
    let err: unknown
    try { compileTemplate(src, 'x.hbs') } catch (e) { err = e }
    expect(err).toBeInstanceOf(TemplateError)
    expect((err as TemplateError).line).toBe(line)
    expect((err as Error).message).toMatch(/^x\.hbs: line \d+: /)
    expect((err as Error).message).toMatch(re)
  }

  it.each([
    ['ok\n{{upper name}}', /helpers are not supported/, 2],
    ['{{> partial}}', /partials/, 1],
    ['{{../x}}', /unsupported expression/, 1],
    ['\n\n{{#with a}}x{{/with}}', /unsupported block/, 3],
    ['{{#if a}}x{{else if b}}y{{/if}}', /else if b/, 1],
    ['{{#each a as |x|}}{{/each}}', /exactly one value/, 1],
    ['{{#if a}}\nx', /not closed/, 1],
    ['{{#if a}}x{{/each}}', /closed by \{\{\/each\}\}/, 1],
    ['x{{/if}}', /without a matching open/, 1],
    ['{{else}}', /outside a block/, 1],
    ['\\{{x}}', /escaped mustache/, 1],
    ['{{^a}}x{{/a}}', /inverse block/, 1],
    ['{{@root.x}}', /unsupported expression/, 1],
    ['{{log}}', /helper name/, 1],
    ['a {{x', /unclosed/, 1],
    ['{{!-- never closed', /unclosed comment/, 1],
  ])('%j', (src, re, line) => fails(src, re, line))
})
