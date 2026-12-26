export interface SnapshotRefLike {
  ref: string;
  role: string;
  name: string;
  url?: string;
  nth: number;
  scope?: string;
  frameUrl?: string;
  frameIndex?: number;
  readOnly?: boolean;
  shadow?: boolean;
  hostPath?: string;
}

export interface SnapshotBaseline<T extends SnapshotRefLike = SnapshotRefLike> {
  revision: number;
  epoch: string;
  optionsKey: string;
  tree: string;
  refs: T[];
}

export interface SnapshotTreeChange {
  prefixLines: number;
  suffixLines: number;
  removedLineCount: number;
  insertedLines: string[];
}

export interface SnapshotDelta<T extends SnapshotRefLike = SnapshotRefLike> {
  baseRevision: number;
  revision: number;
  removedRefs: string[];
  upserts: T[];
  treeChange: SnapshotTreeChange;
}

function refSignature(r: SnapshotRefLike): string {
  return JSON.stringify([
    r.role,
    r.name,
    r.url ?? null,
    r.nth,
    r.scope ?? null,
    r.frameIndex ?? null,
    r.readOnly ?? false,
    r.shadow ?? false,
    r.hostPath ?? null,
  ]);
}

export function computeTreeChange(
  prevTree: string,
  nextTree: string,
): SnapshotTreeChange {
  const prevLines = prevTree ? prevTree.split("\n") : [];
  const nextLines = nextTree ? nextTree.split("\n") : [];
  const minLen = Math.min(prevLines.length, nextLines.length);

  let prefixLines = 0;
  while (
    prefixLines < minLen &&
    prevLines[prefixLines] === nextLines[prefixLines]
  ) {
    prefixLines++;
  }

  let suffixLines = 0;
  while (
    suffixLines < minLen - prefixLines &&
    prevLines[prevLines.length - 1 - suffixLines] ===
      nextLines[nextLines.length - 1 - suffixLines]
  ) {
    suffixLines++;
  }

  const removedLineCount = prevLines.length - prefixLines - suffixLines;
  const insertedLines = nextLines.slice(
    prefixLines,
    nextLines.length - suffixLines,
  );

  return {
    prefixLines,
    suffixLines,
    removedLineCount,
    insertedLines,
  };
}

export function computeSnapshotDelta<T extends SnapshotRefLike>(
  base: SnapshotBaseline<T>,
  next: { revision: number; tree: string; refs: T[] },
): { mode: "unchanged" | "delta" | "full"; delta?: SnapshotDelta<T> } {
  const baseMap = new Map(base.refs.map((r) => [r.ref, r]));
  const nextMap = new Map(next.refs.map((r) => [r.ref, r]));

  const removedRefs: string[] = [];
  for (const ref of baseMap.keys()) {
    if (!nextMap.has(ref)) removedRefs.push(ref);
  }

  const upserts: T[] = [];
  for (const [ref, entry] of nextMap.entries()) {
    const prev = baseMap.get(ref);
    if (!prev || refSignature(prev) !== refSignature(entry)) {
      upserts.push(entry);
    }
  }

  const treeChange = computeTreeChange(base.tree, next.tree);
  if (
    removedRefs.length === 0 &&
    upserts.length === 0 &&
    treeChange.removedLineCount === 0 &&
    treeChange.insertedLines.length === 0
  ) {
    return { mode: "unchanged" };
  }

  const delta: SnapshotDelta<T> = {
    baseRevision: base.revision,
    revision: next.revision,
    removedRefs,
    upserts,
    treeChange,
  };

  const deltaSize = JSON.stringify(delta).length;
  const fullSize = JSON.stringify({ tree: next.tree, refs: next.refs }).length;
  if (deltaSize >= fullSize) {
    return { mode: "full" };
  }

  return { mode: "delta", delta };
}

export function clipTreeDepth(tree: string, maxDepth: number): string {
  if (!tree) return tree;
  const lines = tree.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (line.startsWith("[frame ") || line.startsWith("[shadow ")) {
      kept.push(line);
      continue;
    }
    const leading = line.length - line.trimStart().length;
    const depth = Math.floor(leading / 2);
    if (depth <= maxDepth) kept.push(line);
  }
  return kept.join("\n");
}

export function filterSnapshotByQuery<T extends SnapshotRefLike>(
  tree: string,
  refs: T[],
  query: string,
): { tree: string; refs: T[] } {
  const needle = query.trim().toLowerCase();
  if (!needle) return { tree, refs };
  const matchedRefs = refs.filter((r) =>
    [r.ref, r.role, r.name, r.url ?? "", r.hostPath ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
  const refSet = new Set(matchedRefs.map((r) => r.ref));
  const matchedLines = tree
    .split("\n")
    .filter((line) => {
      if (line.toLowerCase().includes(needle)) return true;
      for (const ref of refSet) {
        if (line.includes(`[ref=${ref}]`) || line.startsWith(`${ref} `)) {
          return true;
        }
      }
      return false;
    })
    .join("\n");
  return { tree: matchedLines, refs: matchedRefs };
}

export function capSnapshotRefs<T extends SnapshotRefLike>(
  refs: T[],
  maxRefs: number,
): { refs: T[]; omittedRefs: number } {
  if (refs.length <= maxRefs) return { refs, omittedRefs: 0 };
  return {
    refs: refs.slice(0, maxRefs),
    omittedRefs: refs.length - maxRefs,
  };
}
