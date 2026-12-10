// The engine's entry for guest pages (web/src/public/<id>): Aird's JSON calls
// and typed errors, without the worker, cache or live updates a signed-in page
// starts. '@engine' would pull all of that into a guest bundle (~10 KB gzipped
// plus comlink and idb), so public pages import this instead:
//
//   const http = createHttp({ xsrf: readXsrfCookie });
//   const slots = await http.get<Slots>('/api/book/ana/intro/slots?from=…');
//
// The server sets the _xsrf cookie on the guest page; POSTs send it back.
// openSocket (see socket.ts) is here too, for guest protocols such as P2P
// signalling.
export { EngineError, isEngineError, isTransient } from './errors';
export { createHttp } from './http';
export type { Http, HttpOptions, RequestOptions } from './http';
export type { EngineErrorCode, EngineErrorInfo } from './types';
export { readXsrfCookie } from './xsrf';
export { openSocket, SOCKET_AUTH_REFUSED } from './socket';
export type { Socket, SocketClose, SocketOptions, SocketState } from './socket';
