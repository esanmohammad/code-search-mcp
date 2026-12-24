/** prod or dev, for lockfiles that only record who depends on whom. */

/**
 * A node reached from a prod root is prod, else one reached from a dev root is
 * dev; a node never reached is absent. Iterative: dependency chains are deep.
 */
export function classifyScopes(
  edges: readonly (readonly number[])[],
  prodRoots: Iterable<number>,
  devRoots: Iterable<number>,
): Map<number, 'prod' | 'dev'> {
  const scopes = new Map<number, 'prod' | 'dev'>();
  for (const [scope, roots] of [['prod', prodRoots], ['dev', devRoots]] as const) {
    const stack = [...roots];
    while (stack.length) {
      const node = stack.pop()!;
      if (scopes.has(node)) continue;
      scopes.set(node, scope);
      for (const next of edges[node] ?? []) stack.push(next);
    }
  }
  return scopes;
}
