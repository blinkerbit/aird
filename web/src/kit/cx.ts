export type ClassValue =
  | string
  | number
  | false
  | null
  | undefined
  | readonly ClassValue[]
  | Readonly<Record<string, unknown>>;

/** Join class names. Falsy values are skipped; object keys are added when their value is truthy. */
export function cx(...values: ClassValue[]): string {
  const out: string[] = [];
  const add = (value: ClassValue): void => {
    if (value === null || value === undefined || value === false || value === '' || value === 0) return;
    if (typeof value === 'string' || typeof value === 'number') {
      out.push(String(value));
    } else if (Array.isArray(value)) {
      for (const item of value as readonly ClassValue[]) add(item);
    } else {
      for (const [key, on] of Object.entries(value)) if (on) out.push(key);
    }
  };
  for (const value of values) add(value);
  return out.join(' ');
}
