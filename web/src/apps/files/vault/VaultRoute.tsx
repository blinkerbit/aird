// /files/.aird-vault/…: Encrypted storage while the e2ee flag is on. With it
// off, .aird-vault is an ordinary folder name and Files shows it as before.
import type { RouteProps } from '@contracts/section';
import FilesScreen from '../FilesScreen';
import { cleanPath } from '../data/types';
import { vaultFlag } from './data';
import { VaultScreen } from './VaultScreen';
import { VAULT_TOP } from './model';

export default function VaultRoute({ params, query }: Readonly<RouteProps>) {
  const rest = cleanPath(params['rest']);
  const path = rest ? `${VAULT_TOP}/${rest}` : VAULT_TOP;
  if (!vaultFlag()) return <FilesScreen params={{ ...params, path }} query={query} />;
  return <VaultScreen path={path} query={query} />;
}
