import { useEffect, useRef, useState } from 'react';
import type { Project, Shot } from '../../../domain';
import {
  areShotThumbnailInputRefsEqual,
  collectShotThumbnailInputRefs,
  isShotThumbnailRequestCurrent,
  requestShotThumbnail,
  shotThumbnailFingerprint,
  type ShotThumbnailRequestIdentity,
  type ShotThumbnailRequest,
  type ShotThumbnailResult,
} from './shotThumbnail';
import {
  ShotThumbnailPlaceholder,
  type ShotThumbnailPlaceholderStatus,
} from './ShotThumbnailPlaceholder';

export interface ShotThumbnailProps {
  /** When false (Shots tab/panel hidden), skip fingerprint recomputation & loading. */
  active?: boolean;
  showIndex?: boolean;
  index: number;
  name: string;
  project?: Project | null;
  projectRoot?: string;
  shot: Shot;
}

export type ShotThumbnailState =
  | {
      status: 'empty' | 'missing' | 'error';
      fingerprint: string | null;
      message?: string;
    }
  | {
      status: 'loading';
      fingerprint: string;
    }
  | ShotThumbnailResult;

function initialState(
  projectRoot: string | undefined,
  fingerprint: string | null,
  shot: Shot,
): ShotThumbnailState {
  if (shot.layers.length === 0) return { status: 'empty', fingerprint };
  if (!fingerprint || !projectRoot) return { status: 'missing', fingerprint };
  return { status: 'loading', fingerprint };
}

function placeholderMessage(
  status: ShotThumbnailPlaceholderStatus,
  message?: string,
): string | undefined {
  if (message) return message;
  if (status === 'empty') return '暂无可预览画面';
  if (status === 'loading') return '正在生成缩略图';
  if (status === 'missing') return '源素材不可用';
  return '缩略图生成失败';
}

export function useShotThumbnail(
  projectRoot: string | undefined,
  project: Project | null | undefined,
  shot: Shot,
  active = true,
): ShotThumbnailState {
  const fingerprintCacheRef = useRef<{
    inputs: readonly unknown[] | null;
    fingerprint: string | null;
  }>({ inputs: null, fingerprint: null });

  let fingerprint: string | null;
  if (!active) {
    // Hidden Shots tab performs zero fingerprint recomputation.
    fingerprint = fingerprintCacheRef.current.fingerprint;
  } else if (!project) {
    fingerprintCacheRef.current = { inputs: null, fingerprint: null };
    fingerprint = null;
  } else {
    const inputs = collectShotThumbnailInputRefs(project, shot);
    if (areShotThumbnailInputRefsEqual(fingerprintCacheRef.current.inputs, inputs)) {
      fingerprint = fingerprintCacheRef.current.fingerprint;
    } else {
      fingerprint = shotThumbnailFingerprint(project, shot);
      fingerprintCacheRef.current = { inputs, fingerprint };
    }
  }

  const requestRef = useRef<
    (ShotThumbnailRequestIdentity & { request: ShotThumbnailRequest }) | null
  >(null);
  requestRef.current =
    active && project && projectRoot && shot.layers.length > 0 && fingerprint
      ? {
          projectRoot,
          fingerprint,
          request: { projectRoot, project, shot },
        }
      : null;
  const [state, setState] = useState<ShotThumbnailState>(() =>
    initialState(projectRoot, fingerprint, shot),
  );

  useEffect(() => {
    if (!active) return undefined;
    const currentRequest = requestRef.current;
    if (!currentRequest) {
      setState(initialState(projectRoot, fingerprint, shot));
      return undefined;
    }
    let mounted = true;
    const { request, fingerprint: requestFingerprint, projectRoot: requestRoot } =
      currentRequest;
    setState((previous) =>
      previous.status === 'ready' && previous.fingerprint === requestFingerprint
        ? previous
        : { status: 'loading', fingerprint: requestFingerprint },
    );
    void requestShotThumbnail(request).then((result) => {
      if (
        mounted &&
        isShotThumbnailRequestCurrent(requestRef.current, {
          projectRoot: requestRoot,
          fingerprint: result.fingerprint,
        })
      ) {
        setState(result);
      }
    });
    return () => {
      mounted = false;
    };
  }, [active, fingerprint, projectRoot]);

  return state;
}

export function ShotThumbnail({
  active = true,
  showIndex = true,
  index,
  name,
  project,
  projectRoot,
  shot,
}: ShotThumbnailProps): React.JSX.Element {
  const state = useShotThumbnail(projectRoot, project, shot, active);
  if (state.status !== 'ready') {
    const status: ShotThumbnailPlaceholderStatus =
      state.status === 'loading' ? 'loading' : state.status;
    const message = 'message' in state ? state.message : undefined;
    return (
      <ShotThumbnailPlaceholder
        showIndex={showIndex}
        fingerprint={state.fingerprint ?? undefined}
        index={index}
        message={placeholderMessage(status, message)}
        name={name}
        shotId={shot.id}
        status={status}
      />
    );
  }

  return (
    <div
      aria-label={`${name} 合成缩略图`}
      className="shot-thumbnail"
      data-thumbnail-shot-id={shot.id}
      data-shot-thumbnail="true"
      data-thumbnail-fingerprint={state.fingerprint}
      data-thumbnail-status="ready"
      data-testid="shot-thumbnail"
    >
      <img
        alt={`${name} 合成缩略图`}
        decoding="async"
        draggable={false}
        src={state.dataUrl}
      />
    </div>
  );
}
