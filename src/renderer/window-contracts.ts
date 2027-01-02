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

// This module is also type-checked through the store in the Electron graph,
// where the renderer-only global declarations are not loaded.
declare const window: { readonly pandaStage: import('../shared/ipc/panda-stage-bridge').PandaStageBridge };

// Only the private responses from the validated browser bridge qualify. A
// standalone Project passed to store.open() never grants itself this shortcut.
const parsedOpens = new WeakMap<import('../domain').Project, string>();

export async function openForEditor(projectRoot: string) {
  const response = await window.pandaStage.project.open({ projectRoot });
  if (response.ok && response.value.openToken) parsedOpens.set(response.value.project, response.value.projectRoot);
  return response;
}

export async function openRecentForEditor(projectRoot: string, expectedProjectId: string, mode?: 'read-only', signal?: AbortSignal) {
  const read = signal ? { id: crypto.randomUUID() } : undefined;
  const cancel = () => {
    if (read) void window.pandaStage.recentProjects.open({ projectRoot, expectedProjectId,
      read: { ...read, cancel: true } }).catch(() => undefined);
  };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const response = await window.pandaStage.recentProjects.open({ projectRoot, expectedProjectId,
    ...(mode && { mode }), ...(read && { read }) }).finally(() => signal?.removeEventListener('abort', cancel));
  if (!mode && response.ok && response.document.openToken) parsedOpens.set(response.document.project, response.document.projectRoot);
  return response;
}

export function consumeParsedOpen(projectRoot: string, project: import('../domain').Project): boolean {
  const trusted = parsedOpens.get(project) === projectRoot;
  parsedOpens.delete(project);
  return trusted;
}
