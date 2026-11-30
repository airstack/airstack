# Templates

airstack renders `.hbs` files: compose templates (`compose.yaml.hbs`), plugin compose services,
cron scripts and `.env` files, and report sections. The syntax is a small part of Handlebars.
airstack has its own renderer for it (no Handlebars dependency). For this syntax, the output is
the same as Handlebars 4, byte for byte.

## Context

A template sees the machine's merged config: `stack.*`, `host.*`, `plugins.*` and what plugins add
(for example `compose.pluginServices`). Cron script templates also see the job's `vars`.

## Syntax

| Write | Result |
|---|---|
| `{{stack.projectName}}` | The value at that dot path. A missing value prints nothing. |
| `{{{compose.pluginServices}}}` or `{{&x}}` | The same as `{{x}}`. Nothing is HTML-escaped. |
| `{{#if a.b}} … {{else}} … {{/if}}` | The first part when the value is true, else the second part (`{{else}}` is optional). |
| `{{#unless a.b}} … {{/unless}}` | The opposite of `#if`. |
| `{{#each list}} … {{/each}}` | The part once per item. Inside, `{{this}}` is the item and `{{this.x}}` (or `{{x}}`) is a field of it. |
| `{{@index}}`, `{{@key}}`, `{{@first}}`, `{{@last}}` | Inside `#each`: the position, the key (for an object), and whether this is the first or last item. |
| `{{#each list}} … {{else}} … {{/each}}` | The `{{else}}` part when the list or object is empty. |
| `{{!-- note --}}`, `{{! note }}` | A comment. It prints nothing. |
| `{{~x}}`, `{{x~}}` | `~` removes all whitespace (and newlines) on that side of the tag. |

**False values** for `#if`, `#unless` and `#each … {{else}}`: `false`, `null`, a missing value, `""`,
`0` and `[]`. An empty object `{}` and the string `"0"` are true.

**Values** print as text: `false` prints `false`, `0` prints `0`, a list prints `a,b`.

**Lines that hold only a tag.** A line that has only a block tag (`{{#if}}`, `{{else}}`, `{{/each}}`)
or a comment, with optional spaces, is removed with its newline. So this:

```
volumes:
{{#if plugins.x.extra}}
  - /extra:/extra
{{/if}}
  - /data:/data
```

prints no empty line when `plugins.x.extra` is false. Put a tag inside a line (`a {{#if x}}b{{/if}}`)
to keep the line.

**Inside `#each`** paths read from the item, not from the top. `{{stack.x}}` inside
`{{#each list}}` is `list[i].stack.x`. There is no `../` to read from outside the block.

## Not supported

The renderer stops with the file and line when it finds any of these. It never prints a guess.
`airstack fleet check` renders the compose templates, so it reports the error before a deploy.

- helpers: `{{upper name}}`, `{{lookup a b}}`, `{{#with}}`, any other `{{#block}}`
- partials: `{{> name}}`
- parent paths and root: `{{../x}}`, `{{@root.x}}`
- `{{else if x}}`: put an `{{#if}}` inside the `{{else}}` part
- block parameters: `{{#each list as |item|}}`
- `{{^x}}` blocks: use `{{#unless x}}`
- escaped tags: `\{{x}}`

Only the value's own properties are read. `{{a.constructor}}` and `{{a.toString}}` print nothing.
