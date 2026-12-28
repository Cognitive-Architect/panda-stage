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


/** Read only explicit local filename tokens in author list/companion lines.
 * The caller still resolves each permitted exact target, never a glob/URL. */
export function authorCompanionTokens(text: string, isSupportedFile: (name: string) => boolean) {
  const limit = 24;
  const tokens = new Set<string>();
  let incomplete = false;
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:[-*]\s+)?(?:清单|配套(?:素材)?|搭配(?:素材)?|关联素材|catalog|manifest|companions?|related)\s*[:：]\s*(.*?)\s*$/iu.exec(line);
    if (!match) continue;
    // Accept only a complete filename list. A mixed prose/negative/conditional
    // line is evidence needing human interpretation, not a recommendation.
    // Quoted tokens may contain spaces; publish only the exact filename.
    const body = match[1]!;
    const names: string[] = [];
    const item = /“([^”]+)”|"([^"]+)"|'([^']+)'|[^\s"'“”‘’、，,：:；;（）()[\]{}<>]+/uy;
    const separator = /[\s、，,；;]+/uy;
    let offset = 0;
    while (offset < body.length) {
      item.lastIndex = offset;
      const found = item.exec(body);
      if (!found) break;
      const token = found[1] ?? found[2] ?? found[3] ?? found[0];
      if (!token || token.length > 400 || /[:\\\0]/u.test(token) || token.startsWith('/') ||
          token.split('/').some(part => !part || part === '.' || part === '..') || !isSupportedFile(token)) break;
      names.push(token);
      offset = item.lastIndex;
      if (offset === body.length) break;
      separator.lastIndex = offset;
      if (!separator.exec(body)) break;
      offset = separator.lastIndex;
    }
    if (!names.length || offset !== body.length) { incomplete = true; continue; }
    for (const token of names) {
      if (tokens.has(token)) continue;
      if (tokens.size === limit) return { tokens: [...tokens], incomplete: true };
      tokens.add(token);
    }
  }
  return { tokens: [...tokens], incomplete };
}
