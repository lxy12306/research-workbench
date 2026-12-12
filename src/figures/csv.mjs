import { requireText } from '../shared/validation.mjs';

export function parseCsv(source) {
  const text = source.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let closed = false;

  const pushField = () => {
    row.push(field.trim());
    if (row.length > 100) throw new Error('CSV 最多支持 100 列。');
    field = '';
    closed = false;
  };
  const pushRow = () => {
    pushField();
    if (row.some(Boolean)) rows.push(row);
    if (rows.length > 20_001) throw new Error('CSV 最多支持 20,000 行数据。');
    row = [];
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[index + 1] === '"') {
        field += char;
        index++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === '"') {
      if (field || closed) throw new Error('CSV 的引号格式有误。');
      quoted = true;
    } else if (char === ',') pushField();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      pushRow();
    } else if (!closed || char.trim()) {
      if (closed) throw new Error('CSV 的引号格式有误。');
      field += char;
    }
  }
  if (quoted) throw new Error('CSV 有未闭合的引号。');
  if (field || row.length || closed) pushRow();
  const [columns, ...records] = rows;
  if (!columns || columns.some(name => !name) || new Set(columns).size !== columns.length) {
    throw new Error('CSV 第一行须包含唯一且非空的列名。');
  }
  if (records.some(record => record.length !== columns.length)) throw new Error('CSV 每行须与表头具有相同列数。');
  return { columns, records };
}

function number(value) {
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.abs(parsed) <= 1e100 ? parsed : null;
}

export function summarizeCsv(table) {
  return {
    rowCount: table.records.length,
    columns: table.columns.map((name, index) => {
      const values = table.records.map(row => number(row[index])).filter(value => value !== null);
      if (values.length === 0) return { name, numeric: 0 };
      return {
        name, numeric: values.length, min: Math.min(...values), max: Math.max(...values),
        mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      };
    }),
    sample: table.records.slice(0, 8).map(row => row.map(value => value.slice(0, 160))),
  };
}

export function chartAnnotations(annotations) {
  if (!Array.isArray(annotations) || annotations.length > 12) throw new Error('一张图最多保留 12 个标注。');
  return annotations.map(mark => {
    const { x, y, width, height } = mark ?? {};
    if (![x, y, width, height].every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
        !width || !height || x + width > 1.000001 || y + height > 1.000001) throw new Error('标注位置无效。');
    return { x, y, width, height, note: requireText(mark.note, '标注', 250) };
  });
}

export function chartSpec(table, input, source) {
  const { kind, x, y } = input;
  if (!['line', 'bar', 'scatter', 'forest'].includes(kind)) throw new Error('请选择折线图、柱状图、散点图或森林图。');
  const forest = kind === 'forest';
  const yScale = input.yScale || 'linear';
  if (!['linear', 'log'].includes(yScale) || (kind === 'bar' && yScale === 'log')) throw new Error('该图型不支持所选 Y 轴比例。');
  const color = input.color || '#2f7e5a';
  if (!/^#[a-f\d]{6}$/i.test(color)) throw new Error('图表颜色格式无效。');
  const marks = chartAnnotations(input.annotations ?? []);
  const xIndex = table.columns.indexOf(x);
  const yIndex = table.columns.indexOf(y);
  if (xIndex < 0 || yIndex < 0) throw new Error('绘图列不存在。');
  let interval;
  if (forest) {
    const { lower, upper } = input;
    const lowerIndex = table.columns.indexOf(lower);
    const upperIndex = table.columns.indexOf(upper);
    if (lowerIndex < 0 || upperIndex < 0 || new Set([yIndex, lowerIndex, upperIndex]).size !== 3) {
      throw new Error('森林图需要分别选择估计量、下界和上界列。');
    }
    const rawReference = typeof input.reference === 'number' ? String(input.reference) : input.reference;
    const reference = rawReference === undefined || rawReference === '' ? (yScale === 'log' ? 1 : 0) : number(rawReference);
    if (reference === null || (yScale === 'log' && reference <= 0)) throw new Error('参考线数值无效。对数轴的参考值须大于零。');
    interval = { lower, upper, lowerIndex, upperIndex, reference };
  }
  const points = [];
  for (const row of table.records) {
    const vertical = number(row[yIndex]);
    const horizontal = kind === 'scatter' ? number(row[xIndex]) : row[xIndex].slice(0, 100);
    if (vertical === null || (yScale === 'log' && vertical <= 0) || horizontal === null || horizontal === '') continue;
    if (interval) {
      const low = number(row[interval.lowerIndex]);
      const high = number(row[interval.upperIndex]);
      if (low === null || high === null || low > high || (yScale === 'log' && low <= 0)) continue;
      points.push([horizontal, vertical, low, high]);
    } else points.push([horizontal, vertical]);
  }
  if (!points.length) throw new Error('所选列没有可绘制的数据。');
  const cap = forest ? 80 : kind === 'bar' ? 100 : 1500;
  if (points.length > cap) throw new Error(`当前图型最多支持 ${cap} 个数据点。请先筛选 CSV。`);
  return {
    title: requireText(input.title || `${y} 与 ${x}`, '图标题', 140),
    kind, x, y, yScale, color, source, points, skipped: table.records.length - points.length, annotations: marks,
    ...(interval && { lower: interval.lower, upper: interval.upper, reference: interval.reference }),
    note: typeof input.note === 'string' ? input.note.trim().slice(0, 1000) : '',
  };
}
