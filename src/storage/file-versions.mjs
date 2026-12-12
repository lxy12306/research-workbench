import { diffLines } from 'diff';

export const comparedText = /\.(md|mmd|ipynb|txt|tex|typ|bib|csv|json|py|xml|svg|sty|cls|bst)$/i;
const maxBytes = 500_000;

export function compareVersions(before, after) {
  if (!comparedText.test(before.name) || !comparedText.test(after.name)) throw new Error('只可逐行比较文本文件。');
  if (before.data.length > maxBytes || after.data.length > maxBytes) throw new Error('文本版本超过 500 KB，建议下载后比较。');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let baseline;
  let target;
  try {
    baseline = decoder.decode(before.data).replace(/\r\n?/g, '\n');
    target = decoder.decode(after.data).replace(/\r\n?/g, '\n');
  } catch { throw new Error('逐行比较需要 UTF-8 文本。'); }
  const differences = diffLines(baseline, target, { maxEditLength: 2500, timeout: 200 });
  if (!differences) throw new Error('文本版本差异过多，建议下载后比较。');
  const changes = differences.map(change => ({
    kind: change.added ? 'added' : change.removed ? 'removed' : 'same',
    lines: change.count, text: change.value,
  }));
  const summary = { added: 0, removed: 0, same: 0 };
  for (const change of changes) summary[change.kind] += change.lines;
  return { before: { id: before.id, name: before.name, folder: before.folder, created: before.created },
    after: { id: after.id, name: after.name, folder: after.folder, created: after.created }, summary, changes };
}
