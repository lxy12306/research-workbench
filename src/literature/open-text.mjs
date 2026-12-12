export const openTextPageLimit = 30_000;
export const workerOpenTextPageLimit = 8_000;

function splitsSurrogate(text, position) {
  const before = text.charCodeAt(position - 1);
  const after = text.charCodeAt(position);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function openTextPage(snapshot, pmcid, offset, limit) {
  const totalCharacters = snapshot.text.length;
  if (offset >= totalCharacters || splitsSurrogate(snapshot.text, offset)) {
    throw new Error('全文起始位置无效，请使用返回的 nextOffset。');
  }
  let endOffset = Math.min(offset + limit, totalCharacters);
  if (splitsSurrogate(snapshot.text, endOffset)) endOffset += endOffset - offset > 1 ? -1 : 1;
  return {
    pmcid, url: snapshot.sourceUrl, version: snapshot.version, offset, endOffset, totalCharacters,
    nextOffset: endOffset < totalCharacters ? endOffset : null, text: snapshot.text.slice(offset, endOffset),
  };
}

export function openTextCoverage(previous, { version, offset, endOffset, totalCharacters }) {
  const prior = previous?.version === version ? previous.ranges : [];
  const ordered = [...prior, [offset, endOffset]].sort(([left], [right]) => left - right);
  const ranges = [];
  for (const [start, end] of ordered) {
    const last = ranges.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  const coveredFromStart = ranges[0][0] === 0 ? ranges[0][1] : 0;
  return { version, ranges, nextUnreadOffset: coveredFromStart === totalCharacters ? null : coveredFromStart };
}
