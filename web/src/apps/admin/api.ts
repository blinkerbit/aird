// Admin's server calls. /api/admin/* is new (aird/next/admin). Its reply formats
// are shared definitions in aird/next/contracts/wire.schema.json, generated into
// @contracts/wire.generated and checked by the server tests; the names below are
// those types under the names the pages use. Request bodies are typed here, as are
// the old /admin/api/abac/* formats that the access-policy pages (path rules,
// policies, user attributes) reuse.
import type {
  AdminAudit,
  AdminAuthentikSso,
  AdminCreateOptions,
  AdminDecision,
  AdminDecisions,
  AdminDeleted,
  AdminDeviceLogin,
  AdminDirectory,
  AdminDirectorySecrets,
  AdminFlag,
  AdminFlagSaved,
  AdminGitLab,
  AdminGitLabBoard,
  AdminHealth,
  AdminHostingSaved,
  AdminInvite,
  AdminInviteChanged,
  AdminInviteLinked,
  AdminInvites,
  AdminInviteSent,
  AdminLdap,
  AdminLdapConfig,
  AdminLdapSync,
  AdminMailboxCreated,
  AdminMailboxDeleted,
  AdminMailboxes,
  AdminOneDrive,
  AdminOneDriveBrowser,
  AdminPasswordReset,
  AdminPath,
  AdminPaths,
  AdminPathsCreated,
  AdminPlugin,
  AdminPluginAccessSaved,
  AdminPlugins,
  AdminSettings,
  AdminShare,
  AdminSharedMailbox,
  AdminShares,
  AdminShareSaved,
  AdminSockets,
  AdminSocketsSaved,
  AdminUpload,
  AdminUploadSaved,
  AdminUser,
  AdminUserCreated,
  AdminUserDeleted,
  AdminUserDetail,
  AdminUsers,
  AdminFeatureUser,
  AdminFeatures,
} from '@contracts/wire.generated';
import { EngineError, getEngine } from '@engine';

export type { AdminFlag, AdminPlugin, AdminPlugins, AdminSettings, AdminUser, AdminUserDetail, AdminUsers };
export type FlagGroup = AdminFlag['group'];
export type UploadLimits = AdminUpload;
export type SocketLimits = AdminSockets;
export type AuthentikSso = AdminAuthentikSso;
export type CreateOptions = AdminCreateOptions;
export type Invite = AdminInvite;
export type Directory = AdminDirectory;
/** Shown on request and audited: keep it in the screen's own state, never in a store or cache. */
export type DirectorySecrets = AdminDirectorySecrets;
export type SharedMailbox = AdminSharedMailbox;
export type Mailboxes = AdminMailboxes;
export type PluginScope = AdminPlugin['scope'];
export type OneDriveSettings = AdminOneDrive;
export type GitLabBoard = AdminGitLabBoard;
export type GitLabSettings = AdminGitLab;
export type DeviceLogin = AdminDeviceLogin;
export type AuditPage = AdminAudit;
export type Decision = AdminDecision;
export type Decisions = AdminDecisions;
export type Share = AdminShare;
export type Shares = AdminShares;
export type PathMount = AdminPath;
export type LdapConfig = AdminLdapConfig;
export type LdapSync = AdminLdapSync;

// Request bodies.
export type AccountType = 'internal' | 'external' | 'service_account';

export interface NewUser {
  readonly username: string;
  readonly password: string;
  readonly role: 'admin' | 'user';
  readonly name?: string;
  readonly email?: string;
  readonly type?: AccountType;
  readonly path?: string;
  readonly active?: boolean;
  readonly groups?: readonly string[];
  readonly roles?: readonly string[];
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly confirmSuperuser?: boolean;
}

export interface UserChanges {
  readonly username?: string;
  readonly displayName?: string;
  readonly role?: 'admin' | 'user';
  readonly active?: boolean;
  readonly authentikUsername?: string;
  readonly email?: string;
  readonly password?: string;
}

export interface DirectoryChanges {
  readonly enabled?: boolean;
  readonly baseUrl?: string;
  readonly token?: string;
  readonly flowId?: string;
  readonly fromAddress?: string;
  readonly publicBase?: string;
  readonly relayPort?: number;
}

export interface NewShare {
  readonly name: string;
  readonly folderPath: string;
  readonly protocol: 'smb' | 'webdav';
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly readOnly: boolean;
}

export interface NewPath {
  readonly hostPath: string;
  readonly mountName: string;
  readonly everyone: boolean;
  readonly usernames: readonly string[];
  readonly writable: boolean;
}

export type LdapFields = Pick<LdapConfig, 'name' | 'server' | 'baseDn' | 'memberAttribute' | 'userTemplate'> & { readonly active?: boolean };

// The old /admin/api/abac/* formats.
/** A frame from /ws/policy-decisions, the old audit page's live feed (aird/handlers/abac_handlers.py). */
export interface DecisionFrame {
  readonly type: string;
  readonly username: string;
  readonly action: string;
  readonly resource: string | null;
  readonly decision: string;
  readonly reason: string | null;
  readonly policy_id: number | null;
  readonly policy_name: string | null;
  readonly ip: string | null;
  /** Seconds since 1970. */
  readonly decided_at: number;
}

/** /admin/api/abac/tags: a glob that gives matching paths a tag. */
export interface TagRule {
  readonly id: number;
  readonly tag: string;
  readonly glob_pattern: string;
  readonly priority: number;
  readonly created_at: string | null;
  readonly created_by: string | null;
}

export interface TagRules {
  readonly tags: readonly TagRule[];
  readonly colors: Readonly<Record<string, string>>;
}

/** /admin/api/abac/policies. */
export interface Policy {
  readonly id: number;
  readonly name: string;
  readonly description: string | null;
  readonly effect: 'permit' | 'deny';
  readonly target_actions: readonly string[];
  readonly condition: Readonly<Record<string, unknown>>;
  readonly priority: number;
  readonly enabled: boolean;
}

export type PolicyFields = Omit<Policy, 'id'>;

export interface UserAttribute {
  readonly id: number;
  readonly username: string;
  readonly key: string;
  readonly value: string;
  readonly updated_at: string | null;
}

const http = () => getEngine().http;
const enc = encodeURIComponent;

export const loadSettings = () => http().get<AdminSettings>('/api/admin/settings');
export const setFlag = (name: string, on: boolean) =>
  http().put<AdminFlagSaved>(`/api/admin/flags/${enc(name)}`, { on });
export const setHosting = (profile: string) => http().put<AdminHostingSaved>('/api/admin/settings/hosting', { profile });
export const saveUpload = (changes: Partial<UploadLimits> & { readonly extensions?: readonly string[] }) =>
  http().put<AdminUploadSaved>('/api/admin/settings/upload', changes);
export const saveSockets = (changes: Partial<SocketLimits>) => http().put<AdminSocketsSaved>('/api/admin/settings/websocket', changes);
export const saveSso = (changes: Partial<Omit<AuthentikSso, 'secretSet'>> & { readonly secret?: string; readonly clearSecret?: boolean }) =>
  http().put<AuthentikSso>('/api/admin/authentik-sso', changes);
export const loadHealth = () => http().get<AdminHealth>('/api/admin/health');

export type { AdminFeatureUser, AdminFeatures };
export type FeatureName = keyof AdminFeatureUser['features'];
export const loadFeatures = () => http().get<AdminFeatures>('/api/admin/features');
export const saveFeature = (username: string, feature: FeatureName, enabled: boolean) =>
  http().patch<AdminFeatureUser>('/api/admin/features', { username, feature, enabled });

export const loadUsers = () => http().get<AdminUsers>('/api/admin/users');
export const loadCreateOptions = () => http().get<CreateOptions>('/api/admin/users/create-options');
export const createUser = (user: NewUser) => http().post<AdminUserCreated>('/api/admin/users', user);
export const loadUser = (id: number) => http().get<AdminUserDetail>(`/api/admin/users/${id}`);
export const updateUser = (id: number, changes: UserChanges) => http().patch<AdminUserDetail>(`/api/admin/users/${id}`, changes);
export const deleteUser = (id: number) => http().del<AdminUserDeleted>(`/api/admin/users/${id}`);
export const resetPassword = (id: number) => http().post<AdminPasswordReset>(`/api/admin/users/${id}/reset-password`, {});

export const loadInvites = () => http().get<AdminInvites>('/api/admin/invites');
export const sendInvite = (email: string, fullAccount: boolean) => http().post<AdminInviteSent>('/api/admin/invites', { email, fullAccount });
export const inviteAction = (id: number, action: 'approve' | 'reject' | 'resend' | 'withdraw', body: Readonly<Record<string, unknown>> = {}) =>
  http().post<AdminInviteChanged>(`/api/admin/invites/${id}/${action}`, body);
export const linkEnrollment = (username: string) => http().post<AdminInviteLinked>('/api/admin/invites/link', { username });
export const saveDirectory = (changes: DirectoryChanges) => http().put<Directory>('/api/admin/invites/settings', changes);
export const loadDirectorySecrets = () => http().get<DirectorySecrets>('/api/admin/invites/secrets');

export const loadMailboxes = () => http().get<Mailboxes>('/api/admin/mailboxes');
export const createMailbox = (local: string, name: string, members: readonly string[]) =>
  http().post<AdminMailboxCreated>('/api/admin/mailboxes', { local, name, members });
export const addMember = (address: string, username: string) => http().post<Mailboxes>(`/api/admin/mailboxes/${enc(address)}/members`, { username });
export const removeMember = (address: string, username: string) => http().del<Mailboxes>(`/api/admin/mailboxes/${enc(address)}/members/${enc(username)}`);
export const deleteMailbox = (address: string, confirm: string) =>
  http().del<AdminMailboxDeleted>(`/api/admin/mailboxes/${enc(address)}`, { query: { confirm } });

export const loadPlugins = () => http().get<AdminPlugins>('/api/admin/plugins');
export const savePluginAccess = (id: string, scope: PluginScope, usernames: readonly string[]) =>
  http().put<AdminPluginAccessSaved>(`/api/admin/plugins/${enc(id)}/access`, { scope, usernames });
export const saveOneDrive = (changes: Partial<Omit<OneDriveSettings, 'tokenConfigured' | 'tokenStatus' | 'storedTokenSet' | 'devicePending' | 'deviceCode' | 'deviceUrl'>> & { readonly token?: string; readonly clearToken?: boolean }) =>
  http().put<OneDriveSettings>('/api/admin/plugins/onedrive', changes);
export const startDeviceLogin = () => http().post<DeviceLogin>('/api/admin/plugins/onedrive/device', {});
export const pollDeviceLogin = () => http().post<DeviceLogin>('/api/admin/plugins/onedrive/device/poll', {});
export const saveOneDriveBrowser = (clientId: string, tenant: string) =>
  http().put<AdminOneDriveBrowser>('/api/admin/plugins/onedrive-browser', { clientId, tenant });
export const saveGitLab = (changes: Partial<Pick<GitLabSettings, 'defaultHost' | 'boards' | 'tokenSource' | 'tokenEnvVar'>> & { readonly token?: string; readonly clearToken?: boolean }) =>
  http().put<GitLabSettings>('/api/admin/plugins/gitlab', changes);

export const loadAudit = (query: { readonly limit: number; readonly offset: number; readonly user?: string; readonly action?: string }) =>
  http().get<AuditPage>('/api/admin/audit', { query });
export const loadDecisions = (query: { readonly limit: number; readonly offset: number; readonly user?: string; readonly decision?: string }) =>
  http().get<Decisions>('/api/admin/decisions', { query });

export const loadShares = () => http().get<Shares>('/api/admin/network-shares');
export const createShare = (share: NewShare) => http().post<AdminShareSaved>('/api/admin/network-shares', share);
export const toggleShare = (id: string, enabled: boolean) => http().patch<AdminShareSaved>(`/api/admin/network-shares/${enc(id)}`, { enabled });
export const deleteShare = (id: string) => http().del<AdminDeleted>(`/api/admin/network-shares/${enc(id)}`);

export const loadPaths = () => http().get<AdminPaths>('/api/admin/paths');
export const createPath = (path: NewPath) => http().post<AdminPathsCreated>('/api/admin/paths', path);
export const deletePath = (id: number) => http().del<AdminDeleted>(`/api/admin/paths/${id}`);

export const loadLdap = () => http().get<AdminLdap>('/api/admin/ldap');
export const createLdap = (fields: LdapFields) => http().post<LdapConfig>('/api/admin/ldap', fields);
export const updateLdap = (id: number, fields: Partial<LdapFields>) => http().patch<LdapConfig>(`/api/admin/ldap/${id}`, fields);
export const deleteLdap = (id: number) => http().del<AdminDeleted>(`/api/admin/ldap/${id}`);

export const loadTagRules = () => http().get<TagRules>('/admin/api/abac/tags');
export const createTagRule = (rule: { readonly tag: string; readonly glob_pattern: string; readonly priority: number; readonly color?: string }) =>
  http().post<TagRule>('/admin/api/abac/tags', { ...rule, auto_color: !rule.color });
export const updateTagRule = (id: number, rule: { readonly tag: string; readonly glob_pattern: string; readonly priority: number }) =>
  http().put<{ readonly updated: true }>('/admin/api/abac/tags', { id, ...rule });
export const deleteTagRule = (id: number) => http().del<{ readonly deleted: true }>('/admin/api/abac/tags', { json: { id } });
export const deleteTagRules = (ids: readonly number[]) => http().del<{ readonly deleted: true; readonly ids: readonly number[] }>('/admin/api/abac/tags', { json: { ids } });
export const deleteTag = (tag: string) => http().del<{ readonly deleted: true; readonly count: number }>('/admin/api/abac/tags', { json: { tag } });
export const renameTag = (oldTag: string, newTag: string) => http().post<{ readonly rules_updated: number }>('/admin/api/abac/tag-rename', { old_tag: oldTag, new_tag: newTag });
export const setTagColor = (tag: string, color: string) => http().put<{ readonly color: string | null }>('/admin/api/abac/tag-colors', { tag, color });
export const importTagRules = (snapshot: TagRules) =>
  http().post<{ readonly created: number; readonly skipped: number }>('/admin/api/abac/tags', { import_snapshot: true, tags: snapshot.tags, colors: snapshot.colors });

/** A share of every file a tag's rules match (the old page's "Create share"). */
export const createTagShare = (tag: string, allowedUsers: readonly string[], expiry: string | null) =>
  http().post<{ readonly url?: string; readonly id?: string; readonly share_id?: string; readonly secret_token?: string | null }>('/share/create', {
    share_type: 'tag',
    tag_name: tag,
    paths: [],
    allowed_users: allowedUsers,
    expiry_date: expiry,
    disable_token: false,
  });

export const loadPolicies = () => http().get<{ readonly policies: readonly Policy[] }>('/admin/api/abac/policies');
export const createPolicy = (policy: PolicyFields) => http().post<Policy>('/admin/api/abac/policies', policy);
export const updatePolicy = (id: number, policy: PolicyFields) => http().post<{ readonly updated: true }>(`/admin/api/abac/policies/${id}`, policy);
export const deletePolicy = (id: number) => http().del<{ readonly deleted: true }>(`/admin/api/abac/policies/${id}`);

export const loadAttributes = () => http().get<{ readonly attrs: readonly UserAttribute[] }>('/admin/api/abac/user-attributes');
export const setAttribute = (username: string, key: string, value: string) => http().post<{ readonly ok: true }>('/admin/api/abac/user-attributes', { username, key, value });
export const deleteAttribute = (username: string, key: string) => http().del<{ readonly deleted: true }>('/admin/api/abac/user-attributes', { json: { username, key } });

/** The server's reason: a code ("username_taken"), a code and a value ("board_invalid:2"), or the old pages' own words. */
export function errorDetail(error: unknown): string {
  return error instanceof EngineError ? error.message : '';
}

export function errorStatus(error: unknown): number | undefined {
  return error instanceof EngineError ? error.status : undefined;
}
