// Aird's own people (GET /api/users/search). Stalwart's directory lookup is
// off by default, so Aird's user list is the directory: each person's address
// is their username at the domain of your own mailbox.
import { getEngine } from '@engine';

export interface DirectoryUser {
  readonly username: string;
  readonly displayName: string;
  readonly email: string | null;
}

interface SearchResult {
  readonly users?: readonly { readonly username: string; readonly display_name?: string | null }[];
}

export function mailDomain(primary: string | null | undefined): string | null {
  const at = primary?.lastIndexOf('@') ?? -1;
  return primary && at > 0 ? primary.slice(at + 1).toLowerCase() : null;
}

/** People whose username or name matches (two characters or more). */
export async function searchDirectory(text: string, domain: string | null, signal?: AbortSignal): Promise<DirectoryUser[]> {
  const query = text.trim();
  if (query.length < 2) return [];
  const result = await getEngine().http.get<SearchResult>('/api/users/search', { query: { q: query }, ...(signal ? { signal } : {}) });
  return (result.users ?? []).map((user) => ({
    username: user.username,
    displayName: user.display_name?.trim() || user.username,
    email: domain ? `${user.username}@${domain}` : null,
  }));
}
