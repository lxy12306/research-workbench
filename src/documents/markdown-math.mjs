import katex from 'katex';

const maxFormula = 4096;

function inlineMath(state, silent) {
  const start = state.pos;
  const source = state.src;
  const dollar = source[start] === '$' && source[start + 1] !== '$' && source[start - 1] !== '$';
  if (!dollar && !source.startsWith('\\(', start)) return false;
  const openingSize = dollar ? 1 : 2;
  const opening = start + openingSize;
  const closing = dollar ? '$' : '\\)';
  const limit = Math.min(state.posMax, opening + maxFormula);
  for (let position = opening; position < limit; position++) {
    if (source[position] === '\n') return false;
    if (!source.startsWith(closing, position)) continue;
    let escapes = 0;
    while (position - escapes > opening && source[position - escapes - 1] === '\\') escapes++;
    if (escapes % 2 === 1) continue;
    const content = source.slice(opening, position);
    if (!content.trim() || (dollar && (content.trim() !== content || /[\d$]/.test(source[position + 1] ?? '')))) return false;
    if (!silent) state.push('math_inline', 'span', 0).content = content.trim();
    state.pos = position + closing.length;
    return true;
  }
  return false;
}

function blockMath(state, start, end, silent) {
  if (state.sCount[start] - state.blkIndent >= 4) return false;
  const first = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
  const opening = first.startsWith('$$') ? '$$' : first.startsWith('\\[') ? '\\[' : null;
  if (!opening) return false;
  const closing = opening === '$$' ? '$$' : '\\]';
  const initial = first.slice(opening.length).trimEnd();
  let last = start;
  const lines = [];
  if (initial.endsWith(closing) && initial.length > closing.length) lines.push(initial.slice(0, -closing.length));
  else {
    lines.push(initial);
    let length = initial.length;
    let closed = false;
    for (last = start + 1; last < end && length <= maxFormula; last++) {
      if (!state.isEmpty(last) && state.sCount[last] < state.blkIndent) break;
      const line = state.src.slice(state.bMarks[last] + state.tShift[last], state.eMarks[last]).trimEnd();
      if (line.endsWith(closing)) {
        lines.push(line.slice(0, -closing.length));
        closed = true;
        break;
      }
      lines.push(line);
      length += line.length + 1;
    }
    if (!closed) return false;
  }
  const content = lines.join('\n').trim();
  if (!content || content.length > maxFormula) return false;
  if (!silent) {
    state.line = last + 1;
    const item = state.push('math_block', 'div', 0);
    item.content = content;
    item.map = [start, last + 1];
  }
  return true;
}

export function formulaHtml(markdown, value, display = false) {
  const tag = display ? 'div' : 'span';
  const wrap = body => '<' + tag + ' class="markdown-math' + (display ? ' markdown-math-display' : '') + '">' + body + '</' + tag + '>';
  try {
    if (value.length > maxFormula) throw new Error('Formula too long');
    return wrap(katex.renderToString(value, { displayMode: display, output: 'mathml', trust: false, strict: 'error',
      throwOnError: true, maxExpand: 150, maxSize: 30 }));
  } catch {
    return wrap('<code>' + markdown.utils.escapeHtml(value) + '</code>');
  }
}

export function markdownMath(markdown) {
  markdown.inline.ruler.before('escape', 'math_inline', inlineMath);
  markdown.block.ruler.before('fence', 'math_block', blockMath, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  markdown.renderer.rules.math_inline = (tokens, index) => formulaHtml(markdown, tokens[index].content);
  markdown.renderer.rules.math_block = (tokens, index) => formulaHtml(markdown, tokens[index].content, true) + '\n';
}
