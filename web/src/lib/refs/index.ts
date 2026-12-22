// References: tokens, what they resolve to, the kinds each section registers,
// the server calls, mail links and the picker's memory. The UI is in '@kit/ref'.
export * from './parse';
export * from './resolve';
export * from './registry';
export * from './api';
export * from './mail';
export * from './frecency';
export { configureRefs, isOffline, refsUser, type RefsConfig, type RefsHttp } from './config';
