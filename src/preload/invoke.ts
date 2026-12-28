import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { z } from 'zod';
import type { IpcChannel } from '../shared/ipc/channels';

export type Unsubscribe = () => void;

/**
 * Binds one fixed contract to a callable that validates the request, invokes
 * exactly that channel, and validates the response (C01-E, #1628).
 *
 * The channel is captured by the closure, so no caller — and therefore no
 * renderer — can pick a channel or reach `ipcRenderer` directly. Request and
 * response validation counts and order stay exactly what each former method
 * did: one parse before the invoke, one parse after it.
 *
 * The public argument is the existing `z.infer` request type rather than
 * `z.input`, because two commit schemas apply defaults. Widening the public
 * signature to `z.input` would be a caller-visible contract change, which
 * C01-E explicitly forbids.
 */
export function invokeContract<Request extends z.ZodType, Response extends z.ZodType>(
  contract: { readonly channel: IpcChannel; readonly request: Request; readonly response: Response },
  /**
   * Finishes a request that has already been validated, for the adapters that
   * must add a nested check whose result has to travel on the wire (the export
   * preparation Project is opaque in its envelope schema). It runs after
   * validation and never replaces it, so a contract binding stays the only
   * place a request is parsed.
   */
  finalize?: (request: z.infer<Request>) => z.infer<Request>,
  parseOptions?: { readonly jitless: true },
): (request: z.infer<Request>) => Promise<z.output<Response>> {
  return async (request: z.infer<Request>): Promise<z.output<Response>> => {
    const parsedRequest = contract.request.parse(request, parseOptions);
    const payload = finalize ? finalize(parsedRequest) : parsedRequest;
    const response: unknown = await ipcRenderer.invoke(contract.channel, payload);
    return contract.response.parse(response);
  };
}

/**
 * Narrow subscription: the Electron event object never reaches the callback,
 * the payload is read through the channel's own strict parse or safe-parse
 * policy, and the returned unsubscribe removes exactly this listener.
 */
export function subscribeValidated<T>(
  channel: IpcChannel,
  read: (rawPayload: unknown) => T | null,
  callback: (payload: T) => void,
): Unsubscribe {
  const listener = (_event: IpcRendererEvent, rawPayload: unknown): void => {
    const payload = read(rawPayload);
    if (payload !== null) callback(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

/** Strict-parse subscription: an invalid payload throws, as it always has. */
export function subscribeStrict<T>(
  channel: IpcChannel,
  parse: (rawPayload: unknown) => T,
  callback: (payload: T) => void,
): Unsubscribe {
  return subscribeValidated(channel, parse, callback);
}

/** Fire-and-forget validated send on a fixed channel. */
export function sendValidated<T>(
  channel: IpcChannel,
  schema: { parse(rawPayload: unknown): T },
  payload: unknown,
): void {
  ipcRenderer.send(channel, schema.parse(payload));
}
