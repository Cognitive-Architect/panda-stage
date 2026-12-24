import type { Project } from '../../domain/models/project';
import { editorialMissMediaIds } from '../../shared/rehearsal-editorial-observation';
import type { EditorialReviewClue } from '../../shared/rehearsal-observation-audit';
import { gridMediaReady, pinProjectMedia } from './desktop-automation-grid-media';

/** A declared intent is not a file proof. Hidden selected registrations still
 * require the same Main-managed SHA verification as visible source images. */
export async function verifyEditorialMissMedia(root:string,project:Project,shotId:string,clue:EditorialReviewClue) {
  const ids=editorialMissMediaIds(project,shotId,clue);
  if (!ids?.size) return false;
  try { return gridMediaReady(await pinProjectMedia(root,project,ids)); }
  catch { return false; }
}
