import path from 'node:path';
import { ArsenalAuthorField, type FlaLibraryResult } from '../../shared/fla-library-api';

type AuthorResult = Extract<FlaLibraryResult, { kind: 'material-author' }>;
type AuthorDocument = AuthorResult['documents'][number];
type Claim = AuthorDocument['claims'][number];
const labels: Record<string, Claim['field']> = {
  author: 'author', '作者': 'author', source: 'source', '来源': 'source',
  license: 'license', '许可': 'license', '许可证': 'license',
  rights: 'rights', '授权': 'rights', '使用范围': 'rights',
  category: 'classification', classification: 'classification', '分类': 'classification',
  structure: 'structure', '结构': 'structure', catalog: 'catalog', manifest: 'catalog', '清单': 'catalog',
};
export const isAuthorText = (file: string) => /\.(txt|md|json|csv)$/iu.test(file);
const basename = (file: string) => path.posix.parse(file).name.normalize('NFC').toLowerCase();
export const sameAuthorStem = (anchor: string, document: string) => path.posix.dirname(anchor) === path.posix.dirname(document) &&
  basename(anchor) === basename(document);
export const directoryAuthorText = (file: string) => isAuthorText(file) &&
  /^(readme|license|licence|manifest|credits|authors?|作者|说明|清单|授权|许可|分类|结构)$/iu.test(basename(file));

/** Literal, short, explicitly labelled lines only. Text is not a permission
 * grant, program, markdown/HTML, URL fetch, or a request for an action. */
export function authorClaims(text: string): { claims: Claim[]; incomplete: boolean } {
  const claims: Claim[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:[-*]\s+)?["']?([^:"'：]{1,30})["']?\s*[:：]\s*(.*?)\s*$/u.exec(line);
    const label = match?.[1]?.trim().toLowerCase();
    const field = label && Object.hasOwn(labels, label) ? labels[label] : undefined;
    if (!field) continue;
    const value = match![2]!.replace(/^"(.+)"[,]?$/u, '$1').trim();
    if (!value) continue;
    if (value.length > 400 || claims.length >= 32) return { claims, incomplete: true };
    if (!claims.some(row => row.field === field && row.value === value)) claims.push({ field, value, manual: false });
  }
  return { claims, incomplete: false };
}

export function summarizeAuthorDocuments(documents: AuthorDocument[], incomplete: boolean): AuthorResult {
  const fields: AuthorResult['fields'] = ArsenalAuthorField.options.map(field => {
    const values = [...new Set(documents.flatMap(doc => doc.claims.filter(claim => claim.field === field).map(claim => claim.value)))];
    if (values.length > 1) return { field, status: 'unknown', reason: 'conflict' };
    if (incomplete) return { field, status: 'unknown', reason: 'incomplete' };
    return values.length ? { field, status: 'reported', value: values[0] } : { field, status: 'unknown', reason: 'missing' };
  });
  return { kind: 'material-author', documents, fields, incomplete };
}
