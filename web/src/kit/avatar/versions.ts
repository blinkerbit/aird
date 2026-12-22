// Pictures that changed while this page was open.
//
// A picture already on the page stays as it was loaded, so a changed one gets
// its version added to the address.
import { signal } from '@preact/signals';

const versions = signal<ReadonlyMap<string, string>>(new Map());

/** The picture at `address` is now `version`: every avatar that shows it loads the new one. */
export function pictureChanged(address: string, version: string): void {
  if (!address || !version || versions.peek().get(address) === version) return;
  versions.value = new Map(versions.peek()).set(address, version);
}

/** The address to load for a picture, with its version once it has changed. */
export function pictureAddress(address: string): string {
  const version = versions.value.get(address);
  return version ? `${address}?v=${encodeURIComponent(version)}` : address;
}
