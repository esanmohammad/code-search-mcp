/**
 * The bounded traversal budget and the dependents of a set of graph nodes,
 * shared by impact_analysis, detect_changes and pull_request_impact.
 */

import { SYMMETRIC_EDGE_TYPES, type GraphEdge, type GraphStore } from '@esankhan3/anvil-knowledge-core';

export const repoOf = (key: string): string => key.split('::')[0] ?? '';

// ---------------------------------------------------------------------------
// Bounded traversal. Store queries run synchronously on the event loop
// (better-sqlite3), so one deep trace through the hub nodes of an org graph
// would stall every other request on its worker. Traversals
// read one frontier level at a time — one store query per NEIGHBOR_BATCH
// keys — and stop at the first limit they reach, saying so in the answer:
// - TRAVERSAL_MAX_NODES: distinct nodes discovered (both halves of a
//   bidirectional search). A frontier 50k wide
//   has fanned out through hubs, and a path found past it says little. It
//   also caps the rows one neighbour query, or one hop of dependents, reads.
// - TRAVERSAL_BUDGET_MS: wall clock, checked before every query, so a call
//   overruns it by one query at most. Batched, discovering 50k nodes takes
//   ~0.1 s, so the clock only stops pathological expansions (dense levels,
//   a cold page cache); 1 s bounds the stall one call can impose on the
//   requests sharing its worker.
// ---------------------------------------------------------------------------

export const TRAVERSAL_MAX_NODES = 50_000;
const TRAVERSAL_BUDGET_MS = 1_000;

export class TraversalBudget {
  private readonly deadline = Date.now() + TRAVERSAL_BUDGET_MS;
  /** Distinct nodes discovered so far. */
  explored = 0;
  /** Set once a limit stopped the traversal. */
  exhausted = false;
  /** Room for another query? Marks the budget exhausted when there isn't. */
  hasRoom(): boolean {
    if (this.explored >= TRAVERSAL_MAX_NODES || Date.now() > this.deadline) this.exhausted = true;
    return !this.exhausted;
  }
}

/** Cross-repo endpoint nodes (routes, topics, tables … declared in a file):
 *  they hang off the file, not off any one entity in it. */
export function endpointsIn(store: GraphStore, keys: string[]): string[] {
  const types = store.nodeTypes(keys);
  return keys.filter((k) => types.get(k) === 'external');
}

export interface Hop { hop: number; edges: GraphEdge[]; total: number; truncated: boolean }
export const HOP_EDGE_CAP = 1000;

/** Dependents of `keys`, those of the `first` keys read before the rest, so the
 *  HOP_EDGE_CAP edges kept start with them whatever the store's order. */
function dependentsOf(store: GraphStore, keys: string[], first?: Set<string>): ReturnType<GraphStore['dependents']> {
  const head = first ? keys.filter((k) => first.has(k)) : [];
  if (head.length === 0 || head.length === keys.length) return store.dependents(keys, HOP_EDGE_CAP, TRAVERSAL_MAX_NODES);
  const a = store.dependents(head, HOP_EDGE_CAP, TRAVERSAL_MAX_NODES);
  if (a.truncated) return a;
  // `total` never exceeds the rows read, so the rest has room for at least one.
  const b = store.dependents(keys.filter((k) => !first!.has(k)), HOP_EDGE_CAP - a.edges.length, TRAVERSAL_MAX_NODES - a.total);
  return { edges: [...a.edges, ...b.edges], total: a.total + b.total, repos: [...new Set([...a.repos, ...b.repos])], truncated: b.truncated };
}

/** Transitive dependents of `scope`, hop by hop: up to HOP_EDGE_CAP edges
 *  kept and TRAVERSAL_MAX_NODES read per hop (`truncated`: the count
 *  stopped there); no further hop once the budget runs out. A dependent
 *  reached only through `fileLevel` nodes is file-level too (added to the set).
 *  Edges into the `first` keys are kept before the others. */
export function dependentHops(store: GraphStore, scope: string[], depth: number, fileLevel: Set<string>, budget: TraversalBudget, first?: Set<string>): { hops: Hop[]; repos: Set<string> } {
  const visited = new Set(scope);
  const repos = new Set<string>();
  const hops: Hop[] = [];
  let frontier = [...scope];
  for (let hop = 1; hop <= depth && frontier.length > 0; hop++) {
    budget.explored = visited.size;
    if (!budget.hasRoom()) break;
    const d = dependentsOf(store, frontier, first);
    const edges = d.edges.filter((e) => !visited.has(e.source));
    const direct = new Set<string>();
    const next: string[] = [];
    for (const e of edges) {
      repos.add(repoOf(e.source));
      if (!fileLevel.has(e.target)) direct.add(e.source);
      if (!visited.has(e.source)) { visited.add(e.source); next.push(e.source); }
    }
    for (const k of next) if (!direct.has(k)) fileLevel.add(k);
    hops.push({ hop, edges, total: d.total - (d.edges.length - edges.length), truncated: d.truncated });
    frontier = next;
  }
  return { hops, repos };
}

/** `+` after a count that stopped at TRAVERSAL_MAX_NODES. */
export const atLeast = (truncated: boolean): string => (truncated ? '+' : '');
export const AT_LEAST_NOTE = `_N+ = at least N: a hop counts at most ${TRAVERSAL_MAX_NODES} dependent edges._`;

export function edgeLine(e: GraphEdge, fileLevel: Set<string>): string {
  const arrow = SYMMETRIC_EDGE_TYPES.has(e.type ?? '') ? '↔' : '→';
  return `- \`${e.source}\` ${arrow} \`${e.target}\` (${e.type ?? 'edge'})${e.evidence ? ` — ${e.evidence}` : ''}${fileLevel.has(e.target) ? ' [file-level]' : ''}`;
}
