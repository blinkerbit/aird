// Types for the kept chat engines in aird/static/js, imported through @legacy.
// Only what the new app calls is declared; the engines stay plain JavaScript.

declare module '@legacy/chat-calls.js' {
  export interface LegacyCallsContext {
    me?: string;
    api?: (path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<Record<string, unknown>>;
    getActiveConvId?: () => string;
    getActiveConv?: () => { id: string; members: { username: string }[] } | null;
    getConvPeerName?: (conversationId: string) => string;
    sendWs?: (frame: Record<string, unknown>) => boolean;
    openConversation?: (conversationId: string) => Promise<void>;
    mountCallChat?: (host: HTMLElement, conversationId: string) => Promise<boolean>;
    releaseCallChat?: () => void;
  }
  export interface LegacyCallSnapshot {
    phase: 'idle' | 'outgoing' | 'incoming' | 'joining' | 'live';
    mode: 'audio' | 'video';
    callId: string;
    conversationId: string;
    incoming: { conversation_id: string; call_id: string; from: string; from_display_name?: string; mode: 'audio' | 'video' } | null;
    minimized: boolean;
    status: string;
    ending: boolean;
  }
  export function initCalls(options: LegacyCallsContext): void;
  export function callSnapshot(): LegacyCallSnapshot;
  export function startConversationCall(conversationId: string, mode?: 'audio' | 'video'): void;
  export function startGroupCall(mode: 'audio' | 'video', invitees?: readonly string[]): void;
  export function joinStandaloneCall(
    session: { url: string; token: string; mode?: 'audio' | 'video'; conversation_id?: string },
    options?: { title?: string },
  ): Promise<void>;
  export function setCallMinimized(on: boolean): void;
  export function isCallMinimized(): boolean;
}

declare module '@legacy/chat-secret.js';

// Loaded for what they put on globalThis (AirdOneDriveFe, AirdChatKeyBackup); see key-backup.ts.
declare module '@legacy/onedrive-fe/index.js';
declare module '@legacy/chat-key-backup.js';
