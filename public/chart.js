const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const tickText = value => value && (Math.abs(value) < 0.001 || Math.abs(value) >= 1e6)
  ? value.toExponential(1) : decimal.format(value);

function bounds(values, zero) {
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (zero) {
    low = Math.min(0, low);
    high = Math.max(0, high);
  }
  if (low === high) {
    const pad = Math.abs(low) * 0.15 || 1;
    high += pad;
    low -= pad;
  } else if (!zero) {
    const pad = (high - low) * 0.08;
    low -= pad;
    high += pad;
  }
  return [low, high];
}

export function chartHeight(chart) {
  return chart.kind === 'forest' ? Math.max(410, 144 + 24 * chart.points.length) : 410;
}

function drawMarks(context, chart, width, height, label, setFont) {
  setFont(12, true);
  for (const mark of chart.annotations ?? []) {
    const px = mark.x * width;
    const py = mark.y * height;
    context.lineWidth = 1.7;
    context.strokeStyle = '#a34d29';
    context.strokeRect(px, py, mark.width * width, mark.height * height);
    context.fillStyle = '#a34d29';
    label(mark.note, px + 4, Math.max(16, py - 5), Math.max(40, width - px - 10));
  }
}

function drawForest(context, chart, width, height, label, setFont) {
  const top = 78;
  const bottom = height - 63;
  const left = 176;
  const right = 520;
  const log = chart.yScale === 'log';
  const scale = log ? Math.log10 : value => value;
  const values = chart.points.flatMap(([, estimate, low, high]) => [estimate, low, high]);
  const [domainLow, domainHigh] = bounds([...values, chart.reference].map(scale), false);
  const minimum = log ? Math.max(Math.log10(Number.MIN_VALUE), domainLow) : domainLow;
  const position = scaled => left + (scaled - minimum) * (right - left) / (domainHigh - minimum);
  const x = value => position(scale(value));
  const rowHeight = Math.min(27, (bottom - top) / chart.points.length);
  const start = top + (bottom - top - rowHeight * chart.points.length) / 2;

  context.fillStyle = '#20372c';
  setFont(21, true);
  label(chart.title, 20, 37, width - 40);
  setFont(12, true);
  label(chart.x, 20, top - 12, left - 30);
  label('估计值 [下界, 上界]', width - 18, top - 12, width - right - 24, 'right');
  setFont(12);
  for (let step = 0; step < 6; step++) {
    const scaled = minimum + (domainHigh - minimum) * step / 5;
    const px = position(scaled);
    context.strokeStyle = '#e0e8df';
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(px, top);
    context.lineTo(px, bottom);
    context.stroke();
    context.fillStyle = '#536b5c';
    label(tickText(log ? 10 ** scaled : scaled), px, bottom + 20, 61, 'center');
  }
  context.strokeStyle = '#8fa398';
  context.beginPath();
  context.moveTo(left, bottom);
  context.lineTo(right, bottom);
  context.stroke();
  context.strokeStyle = '#7b857c';
  context.setLineDash([4, 4]);
  context.beginPath();
  context.moveTo(x(chart.reference), top);
  context.lineTo(x(chart.reference), bottom);
  context.stroke();
  context.setLineDash([]);

  chart.points.forEach(([name, estimate, low, high], index) => {
    const py = start + (index + 0.5) * rowHeight;
    context.fillStyle = '#20372c';
    label(name, 20, py + 4, left - 28);
    label(tickText(estimate) + ' [' + tickText(low) + ', ' + tickText(high) + ']', width - 18, py + 4, width - right - 24, 'right');
    context.fillStyle = chart.color || '#2f7e5a';
    context.strokeStyle = context.fillStyle;
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(x(low), py - 4);
    context.lineTo(x(low), py + 4);
    context.moveTo(x(low), py);
    context.lineTo(x(high), py);
    context.moveTo(x(high), py - 4);
    context.lineTo(x(high), py + 4);
    context.stroke();
    context.fillRect(x(estimate) - 4, py - 4, 8, 8);
  });
  context.fillStyle = '#20372c';
  setFont(12, true);
  label(chart.y, (left + right) / 2, bottom + 45, right - left, 'center');
}

export const chartFontFamily = '"Microsoft YaHei", "WenQuanYi Micro Hei", sans-serif';

export function drawChart(canvas, chart, { fontFamily = chartFontFamily } = {}) {
  const context = canvas.getContext('2d');
  const setFont = (size, bold = false) => { context.font = (bold ? 'bold ' : '') + size + 'px ' + fontFamily; };
  const width = 720;
  const height = chartHeight(chart);
  context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  context.fillStyle = '#fffefa';
  context.fillRect(0, 0, width, height);
  if (chart.kind === 'forest') {
    drawForest(context, chart, width, height, label, setFont);
    drawMarks(context, chart, width, height, label, setFont);
    return;
  }
  const margin = { top: 70, right: 32, bottom: 72, left: 85 };
  const right = width - margin.right;
  const bottom = height - margin.bottom;
  const plotWidth = right - margin.left;
  const plotHeight = bottom - margin.top;
  const points = chart.points;
  const bar = chart.kind === 'bar';
  const scatter = chart.kind === 'scatter';
  const log = chart.yScale === 'log';
  const scale = value => log ? Math.log10(value) : value;
  const [yMin, yMax] = bounds(points.map(point => scale(point[1])), bar);
  const [xMin, xMax] = scatter ? bounds(points.map(point => point[0]), false) : [0, Math.max(1, points.length - 1)];
  const y = value => bottom - (scale(value) - yMin) * plotHeight / (yMax - yMin);
  const x = (value, index) => {
    if (scatter) return margin.left + (value - xMin) * plotWidth / (xMax - xMin);
    if (bar) return margin.left + (index + 0.5) * plotWidth / points.length;
    return points.length === 1 ? margin.left + plotWidth / 2 : margin.left + index * plotWidth / xMax;
  };
  function label(text, px, py, maxWidth, alignment = 'left') {
    let value = String(text);
    if (context.measureText(value).width > maxWidth) {
      while (value && context.measureText(value + '…').width > maxWidth) value = value.slice(0, -1);
      value += '…';
    }
    context.textAlign = alignment;
    context.fillText(value, px, py);
  }
  setFont(21, true);
  context.fillStyle = '#20372c';
  label(chart.title, margin.left, 37, plotWidth);
  setFont(12);
  for (let step = 0; step < 6; step++) {
    const axis = yMin + (yMax - yMin) * step / 5;
    const value = log ? 10 ** axis : axis;
    const py = bottom - plotHeight * step / 5;
    context.strokeStyle = '#e0e8df';
    context.beginPath();
    context.moveTo(margin.left, py);
    context.lineTo(right, py);
    context.stroke();
    context.fillStyle = '#536b5c';
    label(tickText(value), margin.left - 9, py + 4, 61, 'right');
  }
  context.strokeStyle = '#8fa398';
  context.beginPath();
  context.moveTo(margin.left, margin.top);
  context.lineTo(margin.left, bottom);
  context.lineTo(right, bottom);
  context.stroke();
  context.fillStyle = '#536b5c';
  if (scatter) {
    for (let step = 0; step < 6; step++) {
      const value = xMin + (xMax - xMin) * step / 5;
      label(tickText(value), x(value), bottom + 22, 100, 'center');
    }
  } else {
    const step = Math.max(1, Math.ceil(points.length / 7));
    points.forEach(([value], index) => {
      if (index % step === 0) {
        const labelWidth = Math.min(105, plotWidth / Math.ceil(points.length / step) - 5);
        const position = Math.min(right - labelWidth / 2, Math.max(margin.left + labelWidth / 2, x(value, index)));
        label(value, position, bottom + 22, labelWidth, 'center');
      }
    });
  }
  setFont(12, true);
  label(chart.x, margin.left + plotWidth / 2, bottom + 48, plotWidth, 'center');
  context.save();
  context.translate(18, margin.top + plotHeight / 2);
  context.rotate(-Math.PI / 2);
  label(chart.y, 0, 0, plotHeight, 'center');
  context.restore();
  context.fillStyle = chart.color || '#2f7e5a';
  context.strokeStyle = chart.color || '#2f7e5a';
  context.lineWidth = 2.5;
  if (bar) {
    const barWidth = Math.min(56, plotWidth / points.length * .62);
    points.forEach(([horizontal, vertical], index) => {
      const baseline = y(0);
      const value = y(vertical);
      context.fillRect(x(horizontal, index) - barWidth / 2, Math.min(value, baseline), barWidth, Math.abs(value - baseline));
    });
  } else {
    if (!scatter) {
      context.beginPath();
      points.forEach(([horizontal, vertical], index) => {
        if (index === 0) context.moveTo(x(horizontal, index), y(vertical));
        else context.lineTo(x(horizontal, index), y(vertical));
      });
      context.stroke();
    }
    context.globalAlpha = scatter ? .73 : 1;
    points.forEach(([horizontal, vertical], index) => {
      context.beginPath();
      context.arc(x(horizontal, index), y(vertical), points.length > 100 ? 2 : 4, 0, Math.PI * 2);
      context.fill();
    });
    context.globalAlpha = 1;
  }
  drawMarks(context, chart, width, height, label, setFont);
}
