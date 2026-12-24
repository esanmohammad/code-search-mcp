/** Backstage `catalog-info.yaml` entities: who owns what, as the repo declares it. */

import { parseAllDocuments } from 'yaml';
import { scrubInventoryString } from './scrub.js';
import type { CatalogEntity, CatalogFile, ProblemReason } from './types.js';

const MAX_DOCS = 200;
const MAX_FIELD = 200;
const ANNOTATIONS = ['github.com/project-slug', 'github.com/team-slug', 'backstage.io/source-location'] as const;
const OPTIONAL_FIELDS = ['system', 'domain', 'type', 'lifecycle'] as const;

const clean = (s: string): string => scrubInventoryString(s).slice(0, MAX_FIELD);

/**
 * Backstage's `[kind:][namespace/]name`; kind defaults to group, namespace to
 * the entity's. Null when it is not a valid reference: an empty name, or a
 * name that holds another `/` (`group:a/b/c`).
 */
export function parseOwnerRef(raw: string, namespace: string): CatalogEntity['owner'] {
  if (raw.includes('${{')) return { raw, kind: 'group', namespace, name: raw, template: true };
  const colon = raw.indexOf(':');
  const rest = raw.slice(colon + 1);
  const slash = rest.indexOf('/');
  const name = rest.slice(slash + 1);
  if (!name || name.includes('/')) return null;
  return {
    raw,
    kind: colon > 0 ? raw.slice(0, colon).toLowerCase() : 'group',
    namespace: slash > 0 ? rest.slice(0, slash) : namespace,
    name,
  };
}

/** One document as an entity, or null when it is not one. */
function toEntity(value: any, doc: number): { entity: CatalogEntity; badOwner: ProblemReason | null } | null {
  const { apiVersion, kind, metadata, spec } = value ?? {};
  if (typeof apiVersion !== 'string' || !apiVersion.startsWith('backstage.io/')) return null;
  if (typeof kind !== 'string' || !kind || typeof metadata?.name !== 'string' || !metadata.name) return null;
  const namespace = typeof metadata.namespace === 'string' && metadata.namespace ? clean(metadata.namespace) : 'default';
  const owner = spec?.owner;
  const ref = typeof owner === 'string' ? parseOwnerRef(clean(owner), namespace) : null;
  const entity: CatalogEntity = {
    doc,
    apiVersion: clean(apiVersion),
    kind: clean(kind),
    namespace,
    name: clean(metadata.name),
    owner: ref,
    annotations: {},
  };
  for (const field of OPTIONAL_FIELDS) {
    if (typeof spec?.[field] === 'string') entity[field] = clean(spec[field]);
  }
  for (const key of ANNOTATIONS) {
    const v = metadata.annotations?.[key];
    if (typeof v === 'string') entity.annotations[key] = clean(v);
  }
  const badOwner: ProblemReason | null = owner != null && typeof owner !== 'string' ? 'owner is not a string'
    : typeof owner === 'string' && !ref ? 'owner reference is not valid' : null;
  return { entity, badOwner };
}

export function parseCatalogFile(text: string, path: string): CatalogFile {
  const file: CatalogFile = { path: scrubInventoryString(path), entities: [], problems: [] };
  const problem = (doc: number, reason: ProblemReason) => file.problems.push({ doc, reason });
  let docs;
  try {
    // uniqueKeys: the default duplicate-key check is quadratic in the map size.
    docs = [...parseAllDocuments(text, { uniqueKeys: false, logLevel: 'error' })];
  } catch {
    problem(0, 'invalid YAML');
    return file;
  }
  if (docs.length > MAX_DOCS) problem(0, 'over 200 documents, the rest not read');
  for (let i = 0; i < Math.min(docs.length, MAX_DOCS); i++) {
    const doc = i + 1;
    let value: unknown;
    try {
      if (docs[i].errors.length) throw docs[i].errors[0];
      value = docs[i].toJS({ maxAliasCount: 100 });
    } catch {
      problem(doc, 'invalid YAML');
      continue;
    }
    if (value === null) continue; // an empty document, e.g. after a trailing `---`
    const parsed = toEntity(value, doc);
    if (!parsed) {
      problem(doc, 'not a Backstage entity');
      continue;
    }
    file.entities.push(parsed.entity);
    if (parsed.badOwner) problem(doc, parsed.badOwner);
  }
  return file;
}
