/** A half-open span of zero-based prerequisite ordinals. */
export interface PrerequisiteOrdinalSpan {
  readonly start: number;
  readonly end: number;
}

/** Select old ordinals whose batches change under a constant fresh rank delta. */
export function* prerequisiteBatchCrossings(start: number, end: number, delta: number,
  batchSize: number): IterableIterator<PrerequisiteOrdinalSpan> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(delta) ||
      !Number.isSafeInteger(batchSize) || start < 0 || end < start || batchSize < 1 ||
      start + delta < 0 || !Number.isSafeInteger(end + delta)) {
    throw new RangeError('Invalid prerequisite rank span');
  }
  if (start === end || delta === 0) return;
  const width = Math.abs(delta);
  if (width >= batchSize) {
    yield { start, end };
    return;
  }

  // An insertion crosses at the old batch's end. A deletion crosses at its
  // start. Skip the slots in between without visiting their ordinals.
  const bandStart = delta > 0 ? batchSize - width : 0;
  const bandEnd = bandStart + width;
  const offset = start % batchSize;
  let next = start;
  if (offset < bandStart) next += bandStart - offset;
  else if (offset >= bandEnd) next += (batchSize - offset) + bandStart;

  while (next < end) {
    const stop = Math.min(end, next + (bandEnd - next % batchSize));
    yield { start: next, end: stop };
    next = stop + (batchSize - width);
  }
}

interface ChangedPrerequisiteSpans {
  readonly total: number;
  readonly files: ReadonlyMap<string, PrerequisiteOrdinalSpan>;
}

/** Compare both schedules after removing edited and moved runs from their common order. */
export function* shiftedPrerequisiteSpans(previous: ChangedPrerequisiteSpans, fresh: ChangedPrerequisiteSpans,
  retainedMoves: ReadonlySet<string>, batchSize: number): IterableIterator<PrerequisiteOrdinalSpan> {
  const events = new Map<number, { previous: number; fresh: number }>();
  function addEvents(view: ChangedPrerequisiteSpans, side: 'previous' | 'fresh'): number {
    let removed = 0;
    let through = 0;
    const changed = [...view.files.values()].sort((left, right) => left.start - right.start);
    for (const { start, end } of changed) {
      if (start < through || end <= start || end > view.total) throw new RangeError('Invalid changed prerequisite runs');
      const commonStart = start - removed;
      let event = events.get(commonStart);
      if (!event) events.set(commonStart, event = { previous: 0, fresh: 0 });
      event[side] += end - start;
      removed += end - start;
      through = end;
    }
    return view.total - removed;
  }
  const commonTotal = addEvents(previous, 'previous');
  if (addEvents(fresh, 'fresh') !== commonTotal) throw new RangeError('Changed reference runs lose retained prerequisites');

  let start = 0;
  let previousOffset = 0;
  let freshOffset = 0;
  for (const [at, event] of [...events].sort(([a], [b]) => a - b)) {
    yield* prerequisiteBatchCrossings(start + previousOffset, at + previousOffset, freshOffset - previousOffset, batchSize);
    start = at;
    previousOffset += event.previous;
    freshOffset += event.fresh;
  }
  yield* prerequisiteBatchCrossings(start + previousOffset, commonTotal + previousOffset,
    freshOffset - previousOffset, batchSize);

  // Moves preserve their IDs but their own offsets are independent of the
  // common runs that they crossed.
  for (const path of retainedMoves) {
    const before = previous.files.get(path);
    const after = fresh.files.get(path);
    if (!before && !after) continue;
    if (!before || !after || before.end - before.start !== after.end - after.start) {
      throw new RangeError('Moved reference run changed prerequisite count');
    }
    yield* prerequisiteBatchCrossings(before.start, before.end, after.start - before.start, batchSize);
  }
}
