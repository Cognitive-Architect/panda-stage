import { describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  send: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcRenderer: {
    invoke: electronMocks.invoke,
    on: electronMocks.on,
    removeListener: electronMocks.removeListener,
    send: electronMocks.send,
  },
}));

import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import {
  invokeContract,
  sendValidated,
  subscribeStrict,
  subscribeValidated,
} from '../../src/preload/invoke';
import { appInvoke } from '../../src/shared/ipc/invoke/app';
import { projectInvoke } from '../../src/shared/ipc/invoke/project';
import { assetsInvoke } from '../../src/shared/ipc/invoke/assets';
import { exportInvoke, exportPreparationInvoke } from '../../src/shared/ipc/invoke/export';
import { flaInvoke } from '../../src/shared/ipc/invoke/fla';
import { recoveryInvoke } from '../../src/shared/ipc/invoke/recovery';
import { recentProjectsInvoke } from '../../src/shared/ipc/invoke/recent-projects';
import { projectResourceImportInvoke } from '../../src/shared/ipc/invoke/project-resource-import';
import type { InvokeContract } from '../../src/shared/ipc/invoke-contract';

const contracts: ReadonlyArray<readonly [string, InvokeContract]> = [
  ...Object.entries(appInvoke),
  ...Object.entries(projectInvoke),
  ...Object.entries(assetsInvoke),
  ...Object.entries(exportInvoke),
  ...Object.entries(exportPreparationInvoke),
  ...Object.entries(flaInvoke),
  ...Object.entries(recoveryInvoke),
  ...Object.entries(recentProjectsInvoke),
  ...Object.entries(projectResourceImportInvoke),
].map(([name, contract]) => [name, contract] as const);

describe('invoke contracts', () => {
  it('covers the main bridge with contract entries', () => {
    expect(contracts.length).toBeGreaterThanOrEqual(60);
  });

  it('binds every contract to a declared channel', () => {
    const declared = new Set<string>(Object.values(IPC_CHANNELS));
    for (const [name, contract] of contracts) {
      expect(declared.has(contract.channel), `${name} -> ${contract.channel}`).toBe(true);
    }
  });

  it('gives every channel exactly one contract', () => {
    // A copy-pasted channel would silently route two APIs into one handler.
    const seen = new Map<string, string>();
    for (const [name, contract] of contracts) {
      const previous = seen.get(contract.channel);
      expect(previous, `${contract.channel} bound by both ${previous} and ${name}`).toBeUndefined();
      seen.set(contract.channel, name);
    }
  });

  it('carries a request and a response schema for every contract', () => {
    for (const [name, contract] of contracts) {
      expect(typeof contract.request.parse, name).toBe('function');
      expect(typeof contract.response.parse, name).toBe('function');
    }
  });
});

describe('invokeContract', () => {
  it('parses the request, invokes exactly the contract channel, and parses the response', async () => {
    electronMocks.invoke.mockResolvedValueOnce({ message: 'pong', receivedAtMs: 7 });
    const ping = invokeContract(appInvoke.ping);

    await expect(ping({})).resolves.toEqual({ message: 'pong', receivedAtMs: 7 });
    expect(electronMocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.APP_PING, {});
  });

  it('rejects a request the contract schema does not accept, without invoking', async () => {
    electronMocks.invoke.mockClear();
    const ping = invokeContract(appInvoke.ping);

    // The channel is fixed by the contract; the caller cannot smuggle a
    // different capability or an off-schema payload through it.
    await expect(ping({ command: 'fs.read' } as never)).rejects.toThrow();
    expect(electronMocks.invoke).not.toHaveBeenCalled();
  });

  it('rejects a response that does not satisfy the contract schema', async () => {
    electronMocks.invoke.mockResolvedValueOnce({ message: 'unexpected', receivedAtMs: 7 });
    const ping = invokeContract(appInvoke.ping);

    await expect(ping({})).rejects.toThrow();
  });

  it('keeps the void response of the mouth-pose cancel channel', async () => {
    electronMocks.invoke.mockResolvedValueOnce(undefined);
    const cancel = invokeContract(assetsInvoke.cancelMouthPoseAnalysis);

    await expect(cancel({ requestId: '00000000-0000-4000-8000-000000000001' })).resolves.toBeUndefined();
    expect(electronMocks.invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.ASSET_MOUTH_POSE_CANCEL,
      { requestId: '00000000-0000-4000-8000-000000000001' },
    );
  });

  it('keeps the nullable dialogue-silence response', async () => {
    electronMocks.invoke.mockResolvedValueOnce(null);
    const analyze = invokeContract(assetsInvoke.analyzeDialogueSilence);

    await expect(
      analyze({
        projectRoot: 'C:\\demo.pandastage',
        assetId: '10000000-0000-4000-8000-000000000002',
        sha256: 'a'.repeat(64),
      }),
    ).resolves.toBeNull();
  });
});

describe('subscription helpers', () => {
  it('strips the Electron event, passes only the payload, and removes the same listener', () => {
    electronMocks.on.mockClear();
    electronMocks.removeListener.mockClear();
    const seen: unknown[] = [];

    const unsubscribe = subscribeStrict(
      IPC_CHANNELS.EXPORT_JOB_UPDATE,
      (raw) => raw as { jobId: string },
      (payload) => seen.push(payload),
    );

    const [channel, listener] = electronMocks.on.mock.calls[0] as [string, (...args: unknown[]) => void];
    expect(channel).toBe(IPC_CHANNELS.EXPORT_JOB_UPDATE);

    listener({ sender: 'electron-event' }, { jobId: 'job-1' });
    expect(seen).toEqual([{ jobId: 'job-1' }]);

    unsubscribe();
    const [removedChannel, removedListener] = electronMocks.removeListener.mock.calls[0] as [
      string,
      (...args: unknown[]) => void,
    ];
    expect(removedChannel).toBe(IPC_CHANNELS.EXPORT_JOB_UPDATE);
    expect(removedListener).toBe(listener);
  });

  it('ignores a payload the reader rejects when the channel uses a safe read', () => {
    electronMocks.on.mockClear();
    const seen: unknown[] = [];

    subscribeValidated(
      IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST,
      (raw) => (typeof raw === 'string' ? raw : null),
      (payload) => seen.push(payload),
    );

    const [, listener] = electronMocks.on.mock.calls[0] as [string, (...args: unknown[]) => void];
    listener({}, { unexpected: true });
    listener({}, 'valid');
    expect(seen).toEqual(['valid']);
  });

  it('parses a fire-and-forget send before it leaves the preload', () => {
    electronMocks.send.mockClear();
    expect(() =>
      sendValidated(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { parse: () => ({ ok: true }) }, {}),
    ).not.toThrow();
    expect(electronMocks.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { ok: true });
  });
});
