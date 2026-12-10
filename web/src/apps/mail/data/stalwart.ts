// Stalwart's own methods (x:MailRule, x:MaskedEmail). Stalwart lists their
// capability, urn:stalwart:jmap, only under each account, not in the session's
// capabilities, so the engine refuses x: methods ("isn't available here").
// Until the gateway or the engine takes account capabilities into account
// (reported to the foundation), a refused call goes to the gateway directly,
// through the engine's own HTTP client (cookies and XSRF token included).
import { EngineError, getEngine, isEngineError } from '@engine';

type Call = readonly [method: string, args: Readonly<Record<string, unknown>>];
type Answer = readonly [name: string, args: Readonly<Record<string, unknown>>, tag: string];

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'] as const;

function refusedHere(error: unknown): boolean {
  return isEngineError(error) && error.jmapType === 'unknownMethod';
}

/** Run x: calls; returns each call's answer, in order, like engine.jmap(). */
export async function stalwartJmap(calls: readonly Call[]): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const engine = getEngine();
  try {
    return await engine.jmap(calls);
  } catch (error) {
    if (!refusedHere(error)) throw error;
  }
  const session = await engine.jmapSession();
  const reply = await engine.http.post<{ methodResponses?: readonly Answer[] }>(session.apiUrl, {
    using: USING,
    methodCalls: calls.map(([method, args], index) => [method, args, `x${index}`]),
  });
  return (reply.methodResponses ?? []).map(([name, args]) => {
    if (name !== 'error') return args;
    const type = typeof args.type === 'string' ? args.type : 'serverFail';
    throw new EngineError({ code: 'jmap', jmapType: type, message: typeof args.description === 'string' ? args.description : type });
  });
}
