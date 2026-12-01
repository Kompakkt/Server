import { describe, expect, test } from 'bun:test';

import { parseHttpRangeHeaders } from 'src/util/parse-http-range-headers';

describe('parseHttpRangeHeaders', () => {
  describe('valid ranges', () => {
    test('parses a single range', () => {
      expect(parseHttpRangeHeaders('bytes=0-499', 1000)).toEqual([{ start: 0, end: 499 }]);
    });

    test('parses multiple ranges', () => {
      expect(parseHttpRangeHeaders('bytes=0-499,500-999', 1000)).toEqual([
        { start: 0, end: 499 },
        { start: 500, end: 999 },
      ]);
    });

    test('parses an open-ended range', () => {
      expect(parseHttpRangeHeaders('bytes=500-', 1000)).toEqual([{ start: 500, end: 999 }]);
    });

    test('parses a suffix range', () => {
      expect(parseHttpRangeHeaders('bytes=-500', 1000)).toEqual([{ start: 500, end: 999 }]);
    });

    test('clamps suffix range to file start when suffix exceeds file size', () => {
      expect(parseHttpRangeHeaders('bytes=-5000', 1000)).toEqual([{ start: 0, end: 999 }]);
    });

    test('clamps end to fileSize - 1', () => {
      expect(parseHttpRangeHeaders('bytes=0-4999', 1000)).toEqual([{ start: 0, end: 999 }]);
    });

    test('handles whitespace around ranges and dash', () => {
      expect(parseHttpRangeHeaders('bytes= 0 - 499 , 500 - 999 ', 1000)).toEqual([
        { start: 0, end: 499 },
        { start: 500, end: 999 },
      ]);
    });

    test('single-byte file', () => {
      expect(parseHttpRangeHeaders('bytes=0-0', 1)).toEqual([{ start: 0, end: 0 }]);
      expect(parseHttpRangeHeaders('bytes=-1', 1)).toEqual([{ start: 0, end: 0 }]);
    });
  });

  describe('invalid ranges', () => {
    test('rejects non-bytes units', () => {
      expect(parseHttpRangeHeaders('items=0-499', 1000)).toBeNull();
      expect(parseHttpRangeHeaders('', 1000)).toBeNull();
    });

    test('rejects non-numeric start', () => {
      expect(parseHttpRangeHeaders('bytes=a-499', 1000)).toBeNull();
    });

    test('rejects non-numeric suffix length', () => {
      expect(parseHttpRangeHeaders('bytes=-abc', 1000)).toBeNull();
    });

    test('rejects non-numeric end', () => {
      expect(parseHttpRangeHeaders('bytes=0-abc', 1000)).toBeNull();
    });

    test('rejects end before start', () => {
      expect(parseHttpRangeHeaders('bytes=500-499', 1000)).toBeNull();
    });

    test('rejects zero suffix length', () => {
      expect(parseHttpRangeHeaders('bytes=-0', 1000)).toBeNull();
    });

    test('suffix length larger than the file is clamped, not rejected', () => {
      expect(parseHttpRangeHeaders('bytes=-5', 3)).toEqual([{ start: 0, end: 2 }]);
    });

    test('rejects start beyond file size', () => {
      expect(parseHttpRangeHeaders('bytes=1000-', 1000)).toBeNull();
      expect(parseHttpRangeHeaders('bytes=1000-1000', 1000)).toBeNull();
    });

    test('rejects the whole header when one range is invalid', () => {
      expect(parseHttpRangeHeaders('bytes=0-499,1000-1001', 1000)).toBeNull();
    });

    test('rejects empty range list', () => {
      expect(parseHttpRangeHeaders('bytes=', 1000)).toBeNull();
    });
  });
});
