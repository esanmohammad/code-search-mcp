/** CODE_SEARCH_INVENTORY: the dependency inventory and ownership records (off unless `1`). */

let warned = false;

export function inventoryEnabled(): boolean {
  const v = process.env.CODE_SEARCH_INVENTORY;
  if (v === '1') return true;
  if (v && v !== '0' && !warned) {
    warned = true;
    console.warn(`[knowledge-core] CODE_SEARCH_INVENTORY=${JSON.stringify(v).slice(0, 40)} is not 1: the inventory stays off`);
  }
  return false;
}
