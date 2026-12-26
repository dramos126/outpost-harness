// The log's Markdown: whatever the text says, the markup is the renderer's own tags with the
// renderer's own attributes (docs/modules/ui-conversation.md).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderMarkdown } from '../src/ui/markdown.js'

/** The start tags of `html`, their attributes split as a browser's tokenizer splits them. */
function tags(html) {
  const out = []
  let i = 0
  while ((i = html.indexOf('<', i)) >= 0) {
    const m = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(i))
    if (!m) {
      i++
      continue
    }
    i += m[0].length
    const attrs = {}
    for (;;) {
      while (/[\s/]/.test(html[i] || '')) i++
      if (i >= html.length || html[i] === '>') break
      const name = /^=?[^\s/>=]*/.exec(html.slice(i))[0]
      i += name.length
      const value = /^\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/.exec(html.slice(i))
      if (value) i += value[0].length
      attrs[name] = value ? (value[1] ?? value[2] ?? value[3]) : ''
    }
    out.push({ tag: m[1], attrs })
  }
  return out
}

const A = (href, label = href) => `<a href="${href}" target="_blank" rel="noreferrer noopener">${label}</a>`
const p = (html) => `<p>${html}</p>`

test('ordinary links are drawn as links', () => {
  for (const [src, html] of [
    ['[docs](https://e.example/a_b)', p(A('https://e.example/a_b', 'docs'))],
    ['[docs](https://e.example/ "A title")', p(A('https://e.example/', 'docs'))],
    ['[](https://e.example/)', p(A('https://e.example/'))],
    ['[**b** and `c`](https://e.example/)', p(A('https://e.example/', '<strong>b</strong> and <code>c</code>'))],
    ['[mail](mailto:a@e.example)', p(A('mailto:a@e.example', 'mail'))],
    ['see https://e.example/x?a=1&b=2.', p(`see ${A('https://e.example/x?a=1&amp;b=2')}.`)],
    ['(https://e.example/x) **now**', p(`(${A('https://e.example/x')}) <strong>now</strong>`)],
    ['# At https://e.example/x', `<h1>At ${A('https://e.example/x')}</h1>`],
    ['`a` [b](https://e.example/1) `c` https://e.example/2', p(`<code>a</code> ${A('https://e.example/1', 'b')} <code>c</code> ${A('https://e.example/2')}`)],
    ['[x](javascript:void)', p('[x](javascript:void)')],
  ])
    assert.equal(renderMarkdown(src), html, src)
})

test('an address inside a link’s address stays in the address', () => {
  const inner = 'https://b.example/style=position:fixed;inset:0;x:'
  assert.equal(renderMarkdown(`[docs](https://e.example/(${inner})`), p(A(`https://e.example/(${inner}`, 'docs')))
})

test('emphasis marks in an address do not put tags in the href', () => {
  for (const url of ['https://e.example/a**b**c', 'https://e.example/~~x~~', 'https://e.example/__init__.html'])
    assert.equal(tags(renderMarkdown(`[x](${url})`)).find((t) => t.tag === 'a').attrs.href, url)
})

test('an address with a code span in it is no link', () => {
  assert.equal(renderMarkdown('[x](https://e.example/`a`)'), p('[x](https://e.example/<code>a</code>)'))
  assert.equal(renderMarkdown('see https://e.example/`a`'), p('see https://e.example/<code>a</code>'))
})

test('a placeholder typed in the text stands for nothing', () => {
  assert.equal(renderMarkdown('`a` \u00000\u0000 \u00007\u0000'), p('<code>a</code> \uFFFD0\uFFFD \uFFFD7\uFFFD'))
  assert.equal(renderMarkdown('[x](https://e.example/\u00000\u0000)'), p(A('https://e.example/\uFFFD0\uFFFD', 'x')))
})

test('no text gives a tag or an attribute of its own', () => {
  const may = {
    a: ['href', 'target', 'rel'],
    button: ['type', 'class', 'data-path', 'aria-label'],
    pre: ['class', 'data-lang'],
    div: ['class'],
    th: ['style'],
    td: ['style'],
    ol: ['start'],
    li: ['value'],
  }
  const plain = new Set(['p', 'br', 'code', 'strong', 'em', 'del', 'h2', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'ul', 'hr'])
  // Pieces that start, end or break a link, joined every way a few at a time from a fixed seed.
  const bits = ['[', ']', '](', ')', '(', 'https://b.example/', 'mailto:', 'style=color:red', 'src/a.js', 'a/__b__.js', '`', '``', '**', '*', '__', '_', '~~', '"', "'", '<b x=1>', '&quot;', ' ', ' "t"', '\u0000', '\u00000\u0000', '1', '|', ';', '.', '!']
  const blocks = [(s) => s, (s) => `## ${s}`, (s) => `| ${s} | b |\n|:--|--:|\n| c | ${s} |`, (s) => `> ${s}`, (s) => `- ${s}`, (s) => `3. ${s}`, (s) => `\`\`\`${s}\nx`]
  let seed = 7
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n
  for (let i = 0; i < 40000; i++) {
    const src = blocks[next(blocks.length)](Array.from({ length: 3 + next(12) }, () => bits[next(bits.length)]).join(''))
    const html = renderMarkdown(src)
    for (const { tag, attrs } of tags(html)) {
      assert.ok(may[tag] || plain.has(tag), `<${tag}> from ${JSON.stringify(src)}`)
      for (const [name, value] of Object.entries(attrs)) {
        assert.ok(may[tag]?.includes(name), `${tag} ${name} from ${JSON.stringify(src)}`)
        if (name === 'style') assert.match(value, /^text-align:(left|right|center)$/)
        if (name === 'href') assert.match(value, /^(https?:\/\/|mailto:)[^<>]*$/, JSON.stringify(src))
      }
    }
    assert.ok(!html.includes('undefined'), JSON.stringify(src))
  }
})
