import { createHash } from 'node:crypto';

const phases = new Set(['abstract', 'fulltext']);
const decisions = new Set(['pending', 'include', 'exclude', 'uncertain']);

export function screeningAbstractHash(abstract) {
  return typeof abstract === 'string' && abstract.trim()
    ? createHash('sha256').update(abstract).digest('hex') : null;
}

export function reviewStage(value = 'abstract') {
  if (!phases.has(value)) throw new Error('请选择摘要筛查或全文筛查。');
  return value;
}

export function screenBatch(input) {
  const { ids, stage, decision, reason = '' } = input;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 ||
      ids.some(id => typeof id !== 'string' || !id || id.length > 250)) throw new Error('请选择 1 至 500 篇已收藏文献。');
  if (!decisions.has(decision)) throw new Error('请选择有效的筛查决定。');
  if (typeof reason !== 'string' || reason.length > 1000) throw new Error('筛查理由不可超过 1,000 字符。');
  return { ids: [...new Set(ids)], stage: reviewStage(stage), decision, reason: reason.trim() };
}

export function screeningCsv(papers, decisionsByPaper, stage) {
  const decisions = new Map(decisionsByPaper.filter(item => item.stage === stage).map(item => [item.id, item]));
  function quote(value) {
    const text = String(value ?? '');
    const safe = /^[\s\uFEFF]*[=+@-]/u.test(text) || /^[\t\r\n]/u.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  }
  const rows = [['id', 'doi', 'pmid', 'title', 'year', 'stage', 'decision', 'reason', 'reviewer', 'updated']];
  for (const paper of papers) {
    const review = decisions.get(paper.id);
    rows.push([paper.id, paper.doi, paper.pmid, paper.title, paper.year, stage, review?.decision ?? 'pending',
      review?.reason, review?.reviewer, review?.updated]);
  }
  return '\uFEFF' + rows.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
}
