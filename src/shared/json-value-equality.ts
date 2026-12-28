/** Immutable, schema-validated JSON data. Shared subtrees can be skipped entirely. */
export function areJsonValuesEqual(left: unknown, right: unknown, serialized = false): boolean {
  if (serialized ? left === right : Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!areJsonValuesEqual(left[index], right[index], serialized)) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter(
    (key) => leftRecord[key] !== undefined,
  );
  const rightKeys = Object.keys(rightRecord).filter(
    (key) => rightRecord[key] !== undefined,
  );
  if (leftKeys.length !== rightKeys.length) return false;
  for (const [index, key] of leftKeys.entries()) {
    if (serialized && key !== rightKeys[index]) return false;
    if (
      !Object.prototype.hasOwnProperty.call(rightRecord, key) ||
      rightRecord[key] === undefined
    ) {
      return false;
    }
    if (!areJsonValuesEqual(leftRecord[key], rightRecord[key], serialized)) {
      return false;
    }
  }
  return true;
}

// The editor historically compared serialized content. Preserve property order and
// normalize signed zero, while autosave continues to compare unordered records.
export function sameSerializedValue(left: unknown, right: unknown): boolean {
  return areJsonValuesEqual(left, right, true);
}
