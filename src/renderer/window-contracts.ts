import type { z } from 'zod';
import type { WindowPort } from '../shared/ipc/window-port';

// Share the renderer's existing schema graph. The trusted Main handler parses
// independently, even when a page skips these client-side checks.
export function bindWindowContracts(port: WindowPort) {
  function invokeContract<Request extends z.ZodType, Response extends z.ZodType>(
    contract: { readonly channel: keyof WindowPort['calls']; readonly request: Request; readonly response: Response },
    finalize?: (request: z.infer<Request>) => z.infer<Request>,
    parseOptions?: { readonly jitless: true },
  ): (request: z.infer<Request>) => Promise<z.output<Response>> {
    const call = port.calls[contract.channel];
    return async request => {
      const value = contract.request.parse(request, parseOptions);
      const raw = await call(finalize ? finalize(value) : value);
      return contract.response.parse(raw);
    };
  }

  function subscribeValidated<T>(
    channel: keyof WindowPort['listen'],
    read: (raw: unknown) => T | null,
    callback: (payload: T) => void,
  ) {
    return port.listen[channel](raw => {
      const payload = read(raw);
      if (payload !== null) callback(payload);
    });
  }

  function subscribeStrict<T>(
    channel: keyof WindowPort['listen'],
    parse: (raw: unknown) => T,
    callback: (payload: T) => void,
  ) {
    return port.listen[channel](raw => { callback(parse(raw)); });
  }

  return { invokeContract, subscribeValidated, subscribeStrict };
}
