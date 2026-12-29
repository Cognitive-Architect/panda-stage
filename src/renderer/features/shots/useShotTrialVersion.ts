import { useState, useSyncExternalStore } from 'react';
import type { Project } from '../../../domain';
import { editorProjectStore as editor } from '../../stores/EditorProjectStore';

// React can recompute the trial on a newer project while its controls stay
// mounted. Undo can even return the original Project with a newer revision.
export function useShotTrialVersion(project: Project) {
  const live = useSyncExternalStore(editor.subscribePresentation, editor.getEditingSnapshot);
  const [reviewed, setReviewed] = useState(() => ({
    project, revision: live?.revision, instance: editor.getProjectInstanceId(),
  }));
  function current(snapshot: typeof live) {
    return snapshot?.project === project && reviewed.project === project &&
      snapshot.revision === reviewed.revision && editor.getProjectInstanceId() === reviewed.instance;
  }
  return {
    stale: !current(live),
    assertCurrent() {
      if (!current(editor.getEditingSnapshot())) throw Error('工程已变化，请重新对照。');
    },
    refresh() {
      const next = editor.getEditingSnapshot();
      if (next?.project === project && editor.getProjectInstanceId() === reviewed.instance) {
        setReviewed({ project, revision: next.revision, instance: reviewed.instance });
      }
    },
  };
}
