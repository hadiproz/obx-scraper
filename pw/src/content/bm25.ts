const words =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])+/gu;
const cjk =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function tokenize(text: string): string[] {
  const terms: string[] = [];
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(words)) {
    if (!cjk.test(word)) {
      terms.push(word);
      continue;
    }
    let previous = "";
    for (const char of word) {
      if (previous) terms.push(previous + char);
      previous = char;
    }
    if (previous === word) terms.push(word);
  }
  return terms;
}

export function rankByBM25(query: string, documents: readonly string[]) {
  const terms = [...new Set(tokenize(query))];
  if (!documents.length || !terms.length) return [];
  const frequency = new Map<string, number>();
  const singles = terms.filter(
    (term) => cjk.test(term) && [...term].length === 1,
  );
  const documentsByTerm = documents.map((text) => {
    const tokens = tokenize(text);
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const char of singles) if (text.includes(char)) counts.set(char, 1);
    for (const term of terms)
      if (counts.has(term)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return { counts, length: tokens.length };
  });
  const n = documents.length;
  const average =
    documentsByTerm.reduce((sum, doc) => sum + doc.length, 0) / n || 1;
  const k1 = 1.5,
    b = 0.75;
  return documentsByTerm
    .map(({ counts, length }, index) => {
      let score = 0;
      for (const term of terms) {
        const tf = counts.get(term) ?? 0;
        if (!tf) continue;
        const df = frequency.get(term)!;
        const idf = Math.log1p((n - df + 0.5) / (df + 0.5));
        score +=
          (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * length) / average));
      }
      return { index, score, text: documents[index] };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

export function scoreBM25(query: string, text: string) {
  return rankByBM25(query, [text])[0]?.score ?? 0;
}
