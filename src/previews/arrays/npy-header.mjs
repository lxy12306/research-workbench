const literalError = () => new Error('NPY 文件头中的描述、维度或存储顺序无效。');

export function parseNpyHeader(source) {
  let offset = 0;
  let tokens = 0;
  const whitespace = /[ \t\r\n]*/y;
  const numeric = /[+-]?(?:\d+L|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
  const escapes = { '\\': '\\', "'": "'", '"': '"', n: '\n', r: '\r', t: '\t',
    a: '\x07', b: '\b', f: '\f', v: '\v' };

  function match(pattern) {
    pattern.lastIndex = offset;
    const token = pattern.exec(source)?.[0];
    if (token !== undefined) offset += token.length;
    return token;
  }

  function take(token) {
    match(whitespace);
    if (!source.startsWith(token, offset)) return false;
    offset += token.length;
    return true;
  }

  function quoted() {
    const quote = source[offset++];
    let text = '';
    while (offset < source.length) {
      const char = source[offset++];
      if (char === quote) return text;
      if (char !== '\\') {
        if (char.charCodeAt(0) < 32) throw literalError();
        text += char;
        continue;
      }
      const escaped = source[offset++];
      const length = escaped === 'x' ? 2 : escaped === 'u' ? 4 : escaped === 'U' ? 8 : 0;
      if (length) {
        const digits = source.slice(offset, offset + length);
        if (digits.length !== length || /[^a-f0-9]/i.test(digits)) throw literalError();
        const code = Number.parseInt(digits, 16);
        if (code > 0x10ffff) throw literalError();
        text += String.fromCodePoint(code);
        offset += length;
      } else {
        if (!Object.hasOwn(escapes, escaped)) throw literalError();
        text += escapes[escaped];
      }
    }
    throw literalError();
  }

  function sequence(end, depth) {
    const values = [];
    if (take(end)) return values;
    do {
      values.push(value(depth + 1));
      if (take(end)) {
        if (end === ')' && values.length === 1) throw literalError();
        return values;
      }
      if (!take(',')) throw literalError();
    } while (!take(end));
    return values;
  }

  function value(depth) {
    if (++tokens > 8_192 || depth > 24) throw literalError();
    match(whitespace);
    const char = source[offset];
    if (char === "'" || char === '"') return quoted();
    if (take('[')) return sequence(']', depth);
    if (take('(')) return { tuple: sequence(')', depth) };
    if (take('True')) return true;
    if (take('False')) return false;
    if (take('None')) return null;
    const token = match(numeric);
    if (token === undefined) throw literalError();
    const number = Number(token.replace(/L$/, ''));
    if (!Number.isFinite(number)) throw literalError();
    // Numeric field titles are metadata. Keep them distinct from dimension integers.
    return /^[+-]?\d+L?$/.test(token) && Number.isSafeInteger(number) ? number : { numeric: token };
  }

  if (!take('{')) throw literalError();
  const fields = new Map();
  while (!take('}')) {
    const key = value(0);
    if (!['descr', 'shape', 'fortran_order'].includes(key) || fields.has(key) || !take(':')) throw literalError();
    fields.set(key, value(0));
    if (take('}')) break;
    if (!take(',')) throw literalError();
  }
  match(whitespace);
  const descriptor = fields.get('descr');
  const shape = fields.get('shape')?.tuple;
  const fortran = fields.get('fortran_order');
  if (offset !== source.length || !(typeof descriptor === 'string' || Array.isArray(descriptor)) ||
      !Array.isArray(shape) || shape.length > 64 || shape.some(axis => !Number.isSafeInteger(axis) || axis < 0) ||
      typeof fortran !== 'boolean') throw literalError();
  return { descriptor, shape, fortran };
}
