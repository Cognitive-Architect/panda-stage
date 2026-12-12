import { useSyncExternalStore } from 'react';
import type { GenesisActorCreationController } from './createGenesisActor';

export function GenesisActorCreationFeedback({ controller, openInstanceId }: {
  controller: GenesisActorCreationController;
  openInstanceId: number | null;
}): React.JSX.Element | null {
  const feedback = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  if (feedback.kind === 'idle' || feedback.openInstanceId !== openInstanceId) return null;
  return (
    <section className="fla-character-create-recovery" data-testid="genesis-create-feedback"
      role={feedback.kind === 'failed' ? 'alert' : 'status'}>
      <div className="fla-character-create-recovery-copy"><p>{feedback.message}</p></div>
      <div className="fla-character-create-recovery-actions">
        {feedback.kind === 'unknown' ? (
          <button type="button" onClick={() => void controller.query()}>查询保存结果</button>
        ) : feedback.kind !== 'working' ? (
          <button type="button" onClick={() => controller.dismiss()}>关闭提示</button>
        ) : null}
      </div>
    </section>
  );
}
