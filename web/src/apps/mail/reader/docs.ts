// The documents of messages shown in the reader, by "account\nid", so actions
// (translate, print) can work on what's on screen.
const docs = new Map<string, Document>();

export function setFrameDoc(key: string, doc: Document | null): void {
  if (doc) docs.set(key, doc);
  else docs.delete(key);
}

export function frameDocOf(key: string): Document | null {
  const doc = docs.get(key) ?? null;
  // A frame that was removed leaves a document without a window.
  if (doc && !doc.defaultView) {
    docs.delete(key);
    return null;
  }
  return doc;
}
