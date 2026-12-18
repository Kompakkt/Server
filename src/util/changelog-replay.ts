import { type AtomPathSegment, parseAtomPath } from 'json-diff-ts';
import { canonicalizeDocument, type ChangelogDiff } from 'src/util/changelog-diff';

type NonRootSegment = Exclude<AtomPathSegment, { type: 'root' }>;
type DiffOperation = 'add' | 'remove' | 'update';
type DiffAction = 'insert' | 'remove' | 'update';
type Direction = 'forward' | 'reverse';

interface ParsedDiff {
  diff: ChangelogDiff;
  segments: NonRootSegment[];
  operation: DiffOperation;
}

interface ApplyOperation {
  parsed: ParsedDiff;
  action: DiffAction;
  value?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cloneValue = <T>(value: T): T =>
  value === undefined ? value : (structuredClone(value) as T);

const parseDiff = (diff: ChangelogDiff): ParsedDiff => {
  const segments = parseAtomPath(diff.path).filter(
    (segment): segment is NonRootSegment => segment.type !== 'root',
  );
  if (segments.length === 0) throw new Error(`Unsupported changelog path: ${diff.path}`);

  const hasOld = Object.hasOwn(diff, 'old');
  const hasNew = Object.hasOwn(diff, 'new');
  let operation: DiffOperation;
  if (hasOld && hasNew) operation = 'update';
  else if (hasNew) operation = 'add';
  else if (hasOld) operation = 'remove';
  else throw new Error(`Changelog diff has neither old nor new value: ${diff.path}`);

  return { diff, segments, operation };
};

const arraySegmentIndex = (array: unknown[], segment: NonRootSegment): number => {
  if (segment.type === 'index') return segment.index;
  if (segment.type === 'valueFilter') {
    return array.findIndex(item => Bun.deepEquals(item, segment.value));
  }
  if (segment.type === 'keyFilter') {
    const memberPath = segment.memberPath?.length ? segment.memberPath : [segment.property];
    return array.findIndex(item => {
      let current: unknown = item;
      for (const key of memberPath) {
        if (!isRecord(current) || !(key in current)) return false;
        current = current[key];
      }
      return Bun.deepEquals(current, segment.value);
    });
  }
  throw new Error(`Unsupported array path segment: ${segment.type}`);
};

const resolveChild = (container: unknown, segment: NonRootSegment): unknown => {
  if (segment.type === 'property') {
    if (!isRecord(container) || !(segment.name in container)) {
      throw new Error(`Missing property "${segment.name}" in changelog replay`);
    }
    return container[segment.name];
  }
  if (!Array.isArray(container)) {
    throw new Error(`Expected array for changelog segment "${segment.type}"`);
  }
  const index = arraySegmentIndex(container, segment);
  if (index < 0 || index >= container.length) {
    throw new Error(`Changelog array element not found at segment "${segment.type}"`);
  }
  return container[index];
};

const resolveParent = (root: unknown, segments: NonRootSegment[]): unknown => {
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = resolveChild(current, segment);
  }
  return current;
};

const applyUpdate = (root: unknown, segments: NonRootSegment[], value: unknown) => {
  const container = resolveParent(root, segments);
  const last = segments[segments.length - 1]!;
  if (last.type === 'property') {
    if (!isRecord(container)) throw new Error('Expected object for changelog property update');
    container[last.name] = cloneValue(value);
    return;
  }
  if (!Array.isArray(container)) throw new Error('Expected array for changelog element update');
  const index = arraySegmentIndex(container, last);
  if (index < 0 || index >= container.length) {
    throw new Error(`Changelog array element not found for update: ${last.type}`);
  }
  container[index] = cloneValue(value);
};

const applyInsert = (root: unknown, segments: NonRootSegment[], value: unknown) => {
  const container = resolveParent(root, segments);
  const last = segments[segments.length - 1]!;
  if (last.type === 'property') {
    if (!isRecord(container)) throw new Error('Expected object for changelog property insert');
    container[last.name] = cloneValue(value);
    return;
  }
  if (!Array.isArray(container)) throw new Error('Expected array for changelog element insert');
  if (last.type === 'index') {
    if (last.index < 0 || last.index > container.length) {
      throw new Error(`Invalid changelog array insert index ${last.index}`);
    }
    container.splice(last.index, 0, cloneValue(value));
    return;
  }
  const index = arraySegmentIndex(container, last);
  if (index >= 0) container[index] = cloneValue(value);
  else container.push(cloneValue(value));
};

const applyRemove = (root: unknown, segments: NonRootSegment[]) => {
  const container = resolveParent(root, segments);
  const last = segments[segments.length - 1]!;
  if (last.type === 'property') {
    if (!isRecord(container)) throw new Error('Expected object for changelog property removal');
    delete container[last.name];
    return;
  }
  if (!Array.isArray(container)) throw new Error('Expected array for changelog element removal');
  if (last.type === 'index') {
    if (last.index < 0 || last.index >= container.length) {
      throw new Error(`Invalid changelog array removal index ${last.index}`);
    }
    container.splice(last.index, 1);
    return;
  }
  const index = arraySegmentIndex(container, last);
  if (index >= 0) container.splice(index, 1);
};

const operationAction = (operation: DiffOperation, direction: Direction): DiffAction => {
  if (operation === 'update') return 'update';
  if (operation === 'add') return direction === 'forward' ? 'insert' : 'remove';
  return direction === 'forward' ? 'remove' : 'insert';
};

const operationValue = (parsed: ParsedDiff, direction: Direction): unknown => {
  if (parsed.operation === 'add') return parsed.diff.new;
  if (parsed.operation === 'remove') return parsed.diff.old;
  return direction === 'forward' ? parsed.diff.new : parsed.diff.old;
};

const lastSegmentIndex = (parsed: ParsedDiff): number | undefined => {
  const last = parsed.segments[parsed.segments.length - 1];
  return last?.type === 'index' ? last.index : undefined;
};

const sortByPath = (a: ApplyOperation, b: ApplyOperation) =>
  a.parsed.diff.path < b.parsed.diff.path ? -1 : a.parsed.diff.path > b.parsed.diff.path ? 1 : 0;

const sortIndexed = (operations: ApplyOperation[], descending: boolean): ApplyOperation[] =>
  [...operations].sort((a, b) => {
    const aIndex = lastSegmentIndex(a.parsed);
    const bIndex = lastSegmentIndex(b.parsed);
    if (aIndex !== undefined && bIndex !== undefined && aIndex !== bIndex) {
      return descending ? bIndex - aIndex : aIndex - bIndex;
    }
    if (aIndex !== undefined && bIndex === undefined) return -1;
    if (aIndex === undefined && bIndex !== undefined) return 1;
    return sortByPath(a, b);
  });

const applyDiffsToCanonical = (
  document: Record<string, unknown>,
  diffs: readonly ChangelogDiff[],
  direction: Direction,
): Record<string, unknown> => {
  const operations: ApplyOperation[] = diffs.map(diff => {
    const parsed = parseDiff(diff);
    return {
      parsed,
      action: operationAction(parsed.operation, direction),
      value: operationValue(parsed, direction),
    };
  });

  const updates = operations.filter(op => op.action === 'update');
  const inserts = operations.filter(op => op.action === 'insert');
  const removes = operations.filter(op => op.action === 'remove');

  const orderedInsertOps = sortIndexed(inserts, false);
  const orderedRemoveOps = sortIndexed(removes, true);
  const orderedUpdateOps = [...updates].sort(sortByPath);

  const groups: ApplyOperation[][] =
    direction === 'forward'
      ? [orderedRemoveOps, orderedInsertOps, orderedUpdateOps]
      : [orderedInsertOps, orderedRemoveOps, orderedUpdateOps];

  for (const group of groups) {
    for (const operation of group) {
      if (operation.action === 'update') {
        applyUpdate(document, operation.parsed.segments, operation.value);
      } else if (operation.action === 'insert') {
        applyInsert(document, operation.parsed.segments, operation.value);
      } else {
        applyRemove(document, operation.parsed.segments);
      }
    }
  }

  return document;
};

export const applyChangelogDiffs = (
  document: unknown,
  diffs: readonly ChangelogDiff[],
  direction: Direction = 'forward',
): Record<string, unknown> => {
  const canonical = canonicalizeDocument(document);
  if (!isRecord(canonical)) throw new Error('Changelog replay requires an object document');
  return applyDiffsToCanonical(canonical, diffs, direction);
};

/**
 * Reverts the supplied entries (ordered oldest to newest) from the current
 * document, yielding the document state after the entry older than them.
 */
export const revertChangelogEntries = (
  currentDocument: unknown,
  entriesNewerThanTarget: ReadonlyArray<{ diffs: readonly ChangelogDiff[] }>,
): Record<string, unknown> => {
  const canonical = canonicalizeDocument(currentDocument);
  if (!isRecord(canonical)) throw new Error('Changelog replay requires an object document');

  let current = canonical;
  for (let index = entriesNewerThanTarget.length - 1; index >= 0; index--) {
    const entry = entriesNewerThanTarget[index]!;
    current = applyDiffsToCanonical(current, entry.diffs, 'reverse');
  }
  return current;
};
