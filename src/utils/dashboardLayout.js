// Which Dashboard cards a user sees and in what order (#126). The layout is
// an ordered list of { id, visible }; the client fills in cards it doesn't
// list (new ones) at the end, so only known ids are worth storing.

/** The cards the Dashboard can show, in their default order. */
export const DASHBOARD_CARD_IDS = [
  'netWorth',
  'incomeVsExpenses',
  'expenseCategories',
  'incomeCategories',
  'topTags',
  'debts',
  'budgetTracking',
  'monthlyBalance',
  'paymentMethods',
  'cardUsage',
  'bankAccounts',
  'isolatedAccounts',
];

const KNOWN = new Set(DASHBOARD_CARD_IDS);
// Room for cards that get retired, without letting a client store anything big.
const MAX_ITEMS = 50;

/**
 * A layout sent by the client, cleaned: unknown and repeated ids are dropped.
 * Returns undefined when the body isn't a layout at all (400), and null for
 * an explicit null (back to the default).
 */
export function parseDashboardLayout(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_ITEMS) return undefined;
  const seen = new Set();
  const layout = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined;
    const { id, visible } = item;
    if (typeof id !== 'string' || typeof visible !== 'boolean') return undefined;
    if (!KNOWN.has(id) || seen.has(id)) continue;
    seen.add(id);
    layout.push({ id, visible });
  }
  return layout;
}

/** The stored layout (TEXT column) as an array, or null when unset or unreadable. */
export function readDashboardLayout(text) {
  if (!text) return null;
  try {
    return parseDashboardLayout(JSON.parse(text)) ?? null;
  } catch {
    return null;
  }
}
