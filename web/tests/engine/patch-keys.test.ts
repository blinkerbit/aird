// JMAP patches and the engine's keys.
import { describe, expect, it } from 'vitest';
import { keyPrefix, parseRecordKey, queryKey, recordKey, stableJson } from '@engine/keys';
import { applyPatch, inversePatch, patchedProperties, sameValue, splitPath, valueAt } from '@engine/patch';

describe('patch', () => {
  const email = { id: 'e1', keywords: { $seen: true }, mailboxIds: { inbox: true }, 'a/b': 1, name: { full: 'Ana' } };

  it('applies JMAP patch paths, escapes included', () => {
    expect(splitPath('keywords/$seen')).toEqual(['keywords', '$seen']);
    expect(splitPath('a~1b/c~0d')).toEqual(['a/b', 'c~d']);
    const next = applyPatch(email, { 'keywords/$seen': null, 'keywords/$flagged': true, 'mailboxIds/inbox': null, 'mailboxIds/archive': true, subject: 'Hi' });
    expect(next).toEqual({ ...email, keywords: { $flagged: true }, mailboxIds: { archive: true }, subject: 'Hi' });
    // The original is untouched.
    expect(email.keywords).toEqual({ $seen: true });
  });

  it('builds the patch that undoes a patch', () => {
    const patch = { 'keywords/$seen': null, 'keywords/$flagged': true, 'name/full': 'Ana B.', 'a~1b': 2 };
    const inverse = inversePatch(email, patch);
    expect(inverse).toEqual({ 'keywords/$seen': true, 'keywords/$flagged': null, 'name/full': 'Ana', 'a~1b': 1 });
    expect(applyPatch(applyPatch(email, patch), inverse)).toEqual(email);
  });

  it('reads values and the properties a patch touches', () => {
    expect(valueAt(email, 'name/full')).toBe('Ana');
    expect(valueAt(email, 'name/missing/deeper')).toBeUndefined();
    expect(patchedProperties({ 'keywords/$seen': true, 'name/full': 'x', subject: 'y' })).toEqual(['keywords', 'name', 'subject']);
    expect(sameValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
  });
});

describe('keys', () => {
  const where = { source: 'jmap', account: 'a1', type: 'Email' };

  it('writes JSON with sorted keys', () => {
    expect(stableJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });

  it('keys records so a type prefix finds them', () => {
    const key = recordKey(where, 'e"1');
    expect(parseRecordKey(key)).toEqual({ where, id: 'e"1' });
    expect(key.startsWith(keyPrefix(where))).toBe(true);
    expect(recordKey({ ...where, type: 'EmailX' }, 'e1').startsWith(keyPrefix(where))).toBe(false);
  });

  it('keys queries by what they ask, not how it was written', () => {
    const a = queryKey({ ...where, filter: { inMailbox: 'x', hasKeyword: '$seen' }, sort: [{ property: 'receivedAt' }], properties: ['subject'] });
    const b = queryKey({ ...where, sort: [{ property: 'receivedAt' }], filter: { hasKeyword: '$seen', inMailbox: 'x' }, pageSize: 10 });
    expect(a).toBe(b);
    expect(queryKey({ ...where, filter: { inMailbox: 'y' } })).not.toBe(a);
  });
});
