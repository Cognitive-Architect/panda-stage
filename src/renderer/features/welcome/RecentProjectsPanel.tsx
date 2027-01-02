import type { RecentRead } from '../recovery/ProjectSessionController';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Box, MoreHorizontal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { RecentProjectEntry } from '../../../shared/recent-projects-api';
import { DecorativeIcon, useConfirmDialog } from '../../ui';

export type RecentProjectOpenResult =
  | { status: 'opened' }
  | { status: 'blocked'; message: string }
  | { status: 'cancelled' };

export interface RecentProjectsPanelProps {
  refreshToken: number;
  onOpenProject: (
    projectRoot: string,
    expectedProjectId: string,
    read?: RecentRead,
  ) => Promise<RecentProjectOpenResult>;
}

function recentProjectStatusLabel(
  status: RecentProjectEntry['status'],
): string {
  switch (status) {
    case 'missing':
      return '找不到项目';
    case 'mismatched':
      return '项目身份不匹配';
    case 'invalid':
      return '项目文件无效';
    default:
      return '';
  }
}

function formatLauncherTimestamp(lastOpenedAt: string): string {
  return new Date(lastOpenedAt).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function RecentProjectsPanel({
  refreshToken,
  onOpenProject,
}: RecentProjectsPanelProps): React.JSX.Element {
  const [entries, setEntries] = useState<RecentProjectEntry[]>([]);
  const listRef = useRef<HTMLUListElement>(null);
  const [known, setKnown] = useState<RecentProjectEntry[]>([]);
  const [busyRoot, setBusyRoot] = useState<string | null>(null);
  const [status, setStatus] = useState('正在读取最近项目…');

  useEffect(() => {
    let active = true;
    void window.pandaStage.recentProjects.list({ scope: 'known' }).then((response) => {
      if (!active) return;
      if (response.ok) {
        setEntries(response.entries);
        setKnown(response.entries);
        setStatus(
          response.entries.length === 0
            ? '还没有最近项目。'
            : '最近项目已准备就绪。',
        );
      } else {
        setStatus(response.error.message);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshToken]);

  useEffect(() => {
    if (!listRef.current) return;
    let active = true;
    const pending = new Map<Element, RecentProjectEntry>();
    const verify = (card: Element) => {
      const entry = pending.get(card);
      if (!active || !entry) return;
      pending.delete(card);
      const { projectId, projectRoot } = entry;
      void window.pandaStage.recentProjects.list({ scope: { projectId, projectRoot } }).then(result => {
        const checked = result.ok && result.entries[0];
        if (!active || !checked || checked.projectId !== projectId || checked.projectRoot !== projectRoot) return;
        setEntries(current => current.map(item => item === entry ? checked : item));
      }).catch(() => { /* Explicit open still verifies identity. */ });
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(records => {
      for (const { isIntersecting, target } of records) if (isIntersecting) {
        observer?.unobserve(target);
        verify(target);
      }
    });
    known.forEach((entry, index) => {
      const card = listRef.current?.children[index];
      if (!card || entry.status !== 'checking') return;
      pending.set(card, entry);
      if (observer) observer.observe(card);
      else verify(card);
    });
    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [known]);

  const pendingRead = useRef<AbortController | null>(null);
  const [reading, setReading] = useState(false);
  useEffect(() => () => pendingRead.current?.abort(), []);
  const openProject = async (entry: RecentProjectEntry): Promise<void> => {
    pendingRead.current?.abort();
    const request = new AbortController();
    pendingRead.current = request;
    setReading(true);
    setBusyRoot(entry.projectRoot);
    const finish = () => {
      if (pendingRead.current === request) {
        pendingRead.current = null;
        setReading(false);
      }
    };
    try {
      const result = await onOpenProject(entry.projectRoot, entry.projectId, { signal: request.signal, finish });
      if (request.signal.aborted) return;
      if (result.status === 'opened') {
        setStatus(`已打开“${entry.projectName}”。`);
      } else if (result.status === 'blocked') {
        setStatus(result.message);
      } else {
        setStatus(`已取消打开“${entry.projectName}”。`);
      }
    } catch (error) {
      if (!request.signal.aborted) setStatus(error instanceof Error ? error.message : '打开项目失败。');
    } finally {
      if (!request.signal.aborted) {
        finish();
        setBusyRoot(null);
      }
    }
  };

  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const latest = useRef({ entries, refreshToken });
  useEffect(() => { latest.current = { entries, refreshToken }; }, [entries, refreshToken]);
  const cleanup = async (entry: RecentProjectEntry) => {
    setBusyRoot(entry.projectRoot);
    try {
      const scope = { projectRoot: entry.projectRoot, expectedProjectId: entry.projectId };
      let result = await window.pandaStage.recentProjects.cleanup?.(scope);
      if (result?.plan) {
        const { count, approval } = result.plan;
        if (!await requestConfirm({
          title: '整理“' + entry.projectName + '”的旧结构？',
          description: '将永久删除 ' + count + ' 个已停用的旧结构文件。工程位置：' + entry.projectRoot,
          danger: true, confirmLabel: '永久删除',
        })) { setStatus('已取消整理。'); return; }
        if (latest.current.refreshToken !== refreshToken || !latest.current.entries.includes(entry)) {
          setStatus('最近项目已变化，请重新选择。'); return;
        }
        result = await window.pandaStage.recentProjects.cleanup?.({ ...scope, approval });
      }
      if (result?.removed == null) setStatus(result?.reason ?? '无法核对工程，请重新检查。');
      else setStatus(result.removed ? `已整理 ${result.removed} 个旧结构文件。` : '未删除旧结构。');
    } catch { setStatus('整理结果待核对。'); }
    finally { setBusyRoot(null); }
  };

  const removeProject = async (
    entry: RecentProjectEntry,
  ): Promise<void> => {
    setBusyRoot(entry.projectRoot);
    try {
      const response = await window.pandaStage.recentProjects.remove({
        projectRoot: entry.projectRoot,
      });
      if (!response.ok) throw new Error(response.error.message);
      setEntries(response.entries);
      setStatus(`已从最近项目中移除“${entry.projectName}”。`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '移除记录失败。');
    } finally {
      setBusyRoot(null);
    }
  };

  const relocateProject = async (
    entry: RecentProjectEntry,
  ): Promise<void> => {
    setBusyRoot(entry.projectRoot);
    try {
      const response = await window.pandaStage.recentProjects.relocate({
        projectRoot: entry.projectRoot,
      });
      if (!response.ok) throw new Error(response.error.message);
      if (response.status === 'cancelled') {
        setStatus('已取消重新定位，原记录仍保留。');
        return;
      }
      setEntries(response.entries);
      try {
        const result = await onOpenProject(
          response.document.projectRoot,
          response.document.project.id,
        );
        if (result.status === 'opened') {
          setStatus(`已重新定位并打开“${entry.projectName}”。`);
        } else if (result.status === 'blocked') {
          setStatus(`已更新记录位置，但暂时无法打开：${result.message}`);
        } else {
          setStatus(`已更新记录位置，但取消了打开“${entry.projectName}”。`);
        }
      } catch (error) {
        setStatus(
          `已更新记录位置，但打开项目失败：${error instanceof Error ? error.message : '请稍后重试。'}`,
        );
      }
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '重新定位项目失败。',
      );
    } finally {
      setBusyRoot(null);
    }
  };

  return (
    <section
      aria-labelledby="recent-projects-heading"
      className="recent-projects-panel"
      data-presentation="launcher"
      data-testid="recent-projects-panel"
    >
      <div className="recent-projects-heading">
        <div>
          <h2 id="recent-projects-heading">最近项目</h2>
        </div>
        <span>{entries.length}/12</span>
      </div>
      {entries.length === 0 ? (
        <div className="recent-projects-empty-state">
          <p className="recent-projects-empty">还没有最近项目</p>
          <p className="recent-projects-empty-description">
            新建或打开项目后，会显示在这里。
          </p>
        </div>
      ) : (
        <ul
          ref={listRef}
          className="recent-projects-list"
          data-testid="recent-projects-list"
        >
          {entries.map((entry) => {
            const statusLabel = recentProjectStatusLabel(entry.status);
            return (
              <li
                className="recent-project-card"
                data-project-status={entry.status}
                key={`${entry.projectId}:${entry.projectRoot}`}
              >
                <div className="recent-project-launcher-copy">
                  <div className="recent-project-launcher-title">
                    <span
                      aria-hidden="true"
                      className="recent-project-launcher-glyph"
                    >
                      <DecorativeIcon icon={Box} size={19} strokeWidth={1.8} />
                    </span>
                    <strong>{entry.projectName}</strong>
                  </div>
                  <div
                    className="recent-project-launcher-meta"
                    data-testid={
                      (entry.status === 'available' || entry.status === 'checking')
                        ? undefined
                        : 'recent-project-status'
                    }
                  >
                    {(entry.status === 'available' || entry.status === 'checking') ? (
                      <>
                        <span
                          className="recent-project-launcher-path recent-project-path"
                          data-testid="recent-projects-path"
                          title={entry.projectRoot}
                        >
                          {entry.projectRoot}
                        </span>
                        <span
                          aria-hidden="true"
                          className="recent-project-launcher-separator"
                        >
                          ·
                        </span>
                        <time dateTime={entry.lastOpenedAt}>
                          {formatLauncherTimestamp(entry.lastOpenedAt)}
                        </time>
                      </>
                    ) : (
                      <>
                        <time dateTime={entry.lastOpenedAt}>
                          {formatLauncherTimestamp(entry.lastOpenedAt)}
                        </time>
                        <span className="recent-project-launcher-status-label">
                          {statusLabel}
                        </span>
                      </>
                    )}
                  </div>
                </div>
                <div
                  className="recent-projects-actions recent-project-actions"
                  data-testid="recent-projects-actions"
                >
                  {(entry.status === 'available' || entry.status === 'checking' || entry.status === 'invalid') ? (
                    <button
                      className="task4-hit-target recent-project-action-primary"
                      data-task4-core="recent-open"
                      disabled={busyRoot !== null && !reading}
                      onClick={() => {
                        if (busyRoot === null) void openProject(entry);
                        else if (pendingRead.current) {
                          pendingRead.current.abort();
                          pendingRead.current = null;
                          if (entry.projectRoot !== busyRoot) void openProject(entry);
                          else {
                            setReading(false);
                            setBusyRoot(null);
                            setStatus(`已取消打开“${entry.projectName}”。`);
                          }
                        }
                      }}
                      type="button"
                    >
                      {reading && busyRoot === entry.projectRoot ? '取消打开' : entry.status === 'invalid' ? '查找恢复稿' : '打开'}
                    </button>
                  ) : (
                    <button
                      className="task4-hit-target recent-project-action-primary"
                      data-task4-core="recent-relocate"
                      disabled={busyRoot !== null}
                      onClick={() => void relocateProject(entry)}
                      type="button"
                    >
                      重新定位
                    </button>
                  )}
                  <DropdownMenu.Root modal={false}>
                    <DropdownMenu.Trigger asChild>
                      <button
                        aria-label={`打开${entry.projectName}维护菜单`}
                        className="recent-project-more"
                        data-project-root={entry.projectRoot}
                        data-testid="recent-project-more"
                        disabled={busyRoot !== null}
                        type="button"
                      >
                        <DecorativeIcon icon={MoreHorizontal} size={20} />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        align="end"
                        className="workbench-menu recent-project-maintenance-menu"
                        collisionPadding={8}
                        data-testid="recent-project-maintenance-menu"
                        sideOffset={4}
                      >
                        <DropdownMenu.Label className="recent-project-maintenance-note">
                          从最近项目移除，不会删除磁盘上的项目。
                        </DropdownMenu.Label>
                        {entry.status === 'available' && window.pandaStage.recentProjects.cleanup &&
                          <DropdownMenu.Item disabled={busyRoot !== null} onSelect={() => void cleanup(entry)}>
                            整理旧结构…
                          </DropdownMenu.Item>}
                        <DropdownMenu.Item
                          asChild
                          disabled={busyRoot !== null}
                          onSelect={() => void removeProject(entry)}
                        >
                          <button
                            className="task4-hit-target"
                            data-task4-core="recent-remove"
                            disabled={busyRoot !== null}
                            type="button"
                          >
                            从最近项目移除
                          </button>
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <output
        className="recent-projects-status"
        data-testid="recent-projects-status"
      >
        {status}
      </output>
      {confirmDialog}
    </section>
  );
}
