import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';

/**
 * The one implementation of the "is this message really from the window it
 * claims to come from?" check that fifteen Main IPC modules used to carry
 * their own copy of (C01-E, #1628): the expected window exists and is alive,
 * and the sender is that window's `webContents`.
 *
 * The diagnostic is a parameter, not a copy of the algorithm. Three message
 * shapes exist in the product and all of them are load-bearing for tests and
 * for support, so each shape keeps a named entry point instead of collapsing
 * into one message nobody asked for.
 */
type IpcEvent = IpcMainInvokeEvent | IpcMainEvent;

export interface IpcSenderRejection {
  /** Message when the expected window is missing or already destroyed. */
  readonly unavailable: string;
  /** Message when the sender is not that window's `webContents`. */
  readonly untrusted: string;
}

/** Returns the trusted window so a caller can use it for a native dialog. */
export function assertTrustedSender(
  event: Pick<IpcEvent, 'sender'>,
  expectedWindow: BrowserWindow | null,
  rejection: IpcSenderRejection,
): BrowserWindow {
  if (!expectedWindow || expectedWindow.isDestroyed()) {
    throw new Error(rejection.unavailable);
  }
  if (event.sender.id !== expectedWindow.webContents.id) {
    throw new Error(rejection.untrusted);
  }
  return expectedWindow;
}

/** `IPC <channel> rejected: <reason>`, the per-channel diagnostic. */
function channelSenderRejection(channel: string): IpcSenderRejection {
  return {
    unavailable: `IPC ${channel} rejected: target window is unavailable.`,
    untrusted: `IPC ${channel} rejected: untrusted sender.`,
  };
}

/**
 * Per-channel diagnostics for modules that tell "window unavailable" and
 * "untrusted sender" apart. This is the most common shape.
 */
export function assertChannelTrustedSender(
  event: Pick<IpcEvent, 'sender'>,
  expectedWindow: BrowserWindow | null,
  channel: string,
): BrowserWindow {
  return assertTrustedSender(event, expectedWindow, channelSenderRejection(channel));
}

/**
 * A single "untrusted sender" message for both conditions, for the modules that
 * never told the two apart.
 */
export function assertUntrustedSenderOnly(
  event: Pick<IpcEvent, 'sender'>,
  expectedWindow: BrowserWindow | null,
  channel: string,
): BrowserWindow {
  const message = `IPC ${channel} rejected: untrusted sender.`;
  return assertTrustedSender(event, expectedWindow, { unavailable: message, untrusted: message });
}

/** Binds a module-specific one-line diagnostic to a two-argument guard. */
export function fixedSenderGuard(
  message: string,
): (event: IpcEvent, expectedWindow: BrowserWindow | null) => BrowserWindow {
  const rejection: IpcSenderRejection = { unavailable: message, untrusted: message };
  return (event, expectedWindow) => assertTrustedSender(event, expectedWindow, rejection);
}
