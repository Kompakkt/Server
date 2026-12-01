import { describe, expect, test } from 'bun:test';
import { ObjectId } from 'mongodb';

// Importing the module applies the global structuredClone patch
import 'src/util/patch-structured-clone';

describe('patch-structured-clone', () => {
  test('ObjectId at the top level of a plain object survives cloning', () => {
    const id = new ObjectId();
    const doc = { _id: id, name: 'test' };

    const cloned = structuredClone(doc);

    expect(cloned._id).toBeInstanceOf(ObjectId);
    expect(cloned._id).toBe(id);
    expect(cloned).toEqual({ _id: id, name: 'test' });
  });

  test('nested ObjectIds are restored in place', () => {
    const a = new ObjectId();
    const b = new ObjectId();
    const doc = { nested: { a, list: [b] }, plain: 'value' };

    const cloned = structuredClone(doc);

    expect(cloned.nested.a).toBe(a);
    expect(cloned.nested.list[0]).toBe(b);
  });

  test('string _id is converted back to an ObjectId', () => {
    const id = new ObjectId();
    const doc = { _id: id.toHexString() };
    const cloned: { _id: string | ObjectId } = structuredClone(doc);

    expect(cloned._id).toBeInstanceOf(ObjectId);
    expect((cloned._id as ObjectId).toHexString()).toBe(id.toHexString());
  });

  test('plain objects clone independently without ObjectId restoration', () => {
    const doc = { a: { b: [1, 2, 3] }, date: new Date(0) };

    const cloned = structuredClone(doc);

    expect(cloned).toEqual(doc);
    expect(cloned).not.toBe(doc);
    expect(cloned.a).not.toBe(doc.a);
    cloned.a.b.push(4);
    expect(doc.a.b).toEqual([1, 2, 3]);
    expect(cloned.date).toBeInstanceOf(Date);
  });

  test('primitives and null pass through unchanged', () => {
    expect(structuredClone(42)).toBe(42);
    expect(structuredClone('str')).toBe('str');
    expect(structuredClone(null)).toBeNull();
    expect(structuredClone(undefined)).toBeUndefined();
  });

  test('top-level arrays clone but ObjectIds inside them are not restored', () => {
    // Known limitation: restoration only runs for object roots, not arrays
    const doc = [new ObjectId(), 'x'];

    const cloned = structuredClone(doc);

    expect(cloned).not.toBe(doc);
    expect(cloned[0]).toBeInstanceOf(Object);
    expect(cloned[1]).toBe('x');
  });
});
