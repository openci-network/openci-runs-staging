// API token ids and a revoke from a stale tab (server/api-tokens.ts create and revoke, server/db.ts api_token_ids).
// Check: npx --yes tla@0.0.24 specs/tla/api-token-revoke.tla.ts -noTE
// "serial" stands for the token's secret. Bounds: one account, one stale tab, at most 3 tokens. Not modelled: older servers.
interface Token { id: number; serial: number }
let rows: Token[] = [];
let issued = 0;
let last = 0; // api_token_ids.last
let tab: Token | null = null; // the row the stale tab shows
let wrongRevoke = false;

export const createToken = () => {
  if (issued >= 3) return;
  issued += 1;
  last += 1;
  rows = [...rows, { id: last, serial: issued }];
};
export const tabLoads = (index: 0 | 1 | 2) => {
  if (tab !== null || index >= rows.length) return;
  tab = rows[index];
};
export const otherTabRevokes = (index: 0 | 1 | 2) => {
  if (index >= rows.length) return;
  const id = rows[index].id;
  rows = rows.filter((r) => r.id !== id);
};
export const staleTabRevokes = () => {
  if (tab === null) return;
  const shown = tab;
  const hit = rows.find((r) => r.id === shown.id);
  if (hit !== undefined && hit.serial !== shown.serial) wrongRevoke = true;
  rows = rows.filter((r) => r.id !== shown.id);
  tab = null;
};
export const revokeOnlyHitsShownToken = () => !wrongRevoke;
