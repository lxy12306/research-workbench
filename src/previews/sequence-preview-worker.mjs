import { parentPort, workerData } from 'node:worker_threads';

const sampleSize = 120;
const pageSize = 80;

function recordHeader(line, prefix) {
  const header = line.slice(1).trim();
  if (!line.startsWith(prefix) || !header) throw new Error('序列记录缺少标识行。');
  return header.slice(0, 240);
}

function addSequence(record, line) {
  const value = line.replace(/[ \t]/g, '');
  if (!/^[A-Za-z.*?\-]+$/.test(value)) throw new Error('序列行包含无效字符。');
  record.length += value.length;
  if (record.sample.length < sampleSize) record.sample += value.slice(0, sampleSize - record.sample.length);
}

function parseFasta(lines, save) {
  let current;
  for (const line of lines) {
    if (!line.trim() || line.startsWith(';')) continue;
    if (line.startsWith('>')) {
      if (current) save(current);
      current = { id: recordHeader(line, '>'), length: 0, sample: '' };
    } else {
      if (!current) throw new Error('FASTA 记录应从 > 标识行开始。');
      addSequence(current, line);
    }
  }
  if (current) save(current);
}

function parseFastq(lines, save) {
  let index = 0;
  while (index < lines.length) {
    if (!lines[index]) { index++; continue; }
    const record = { id: recordHeader(lines[index++], '@'), length: 0, sample: '' };
    while (index < lines.length && !lines[index].startsWith('+')) addSequence(record, lines[index++]);
    if (index === lines.length || !record.length) throw new Error('FASTQ 记录缺少 + 分隔行或序列。');
    index++;
    let quality = 0;
    while (index < lines.length && quality < record.length) {
      const line = lines[index++];
      if (!/^[!-~]+$/.test(line)) throw new Error('FASTQ 质量行含有无效字符。');
      quality += line.length;
    }
    if (quality !== record.length) throw new Error('FASTQ 质量字符数与序列长度不一致。');
    save(record);
  }
}

try {
  const { data, fastq, page } = workerData;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  const lines = text.split(/\r\n?|\n/);
  let total = 0;
  let symbols = 0;
  let minimum = Infinity;
  let maximum = 0;
  const first = (page - 1) * pageSize;
  const records = [];
  const parse = fastq ? parseFastq : parseFasta;
  parse(lines, record => {
    if (!record.length) throw new Error('文件中含有空序列记录。');
    if (total >= first && total < first + pageSize) records.push(record);
    total++;
    symbols += record.length;
    minimum = Math.min(minimum, record.length);
    maximum = Math.max(maximum, record.length);
  });
  if (!total) throw new Error('没有找到完整的序列记录。');
  const pages = Math.ceil(total / pageSize);
  if (page > pages) throw new Error('序列页码超出范围。');
  parentPort.postMessage({ format: fastq ? 'FASTQ' : 'FASTA', records, total, symbols, minimum, maximum, page, pages });
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取序列文本。' });
}
