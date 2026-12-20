/**
 * Pure sales/activity report calculations for the new POS.
 * Unlike the old loyalty-only report, sales include all POS orders (cash + electronic, tips, tax).
 */
export function addDaysDateKey(key, days) {
  const d = new Date(key + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function dateKeysBetween(from, to) {
  const out = [];
  if (!from || !to || from > to) return out;
  let d = from, guard = 0;
  while (d <= to && guard++ < 400) { out.push(d); d = addDaysDateKey(d, 1); }
  return out;
}

function number(v) { return Number(v) || 0; }
function reportDate(order) { return order.businessDate || String(order.createdAt || '').slice(0, 10); }

export function buildReport({ orders = [], loyaltyTransactions = [], replacements = [], from, to }) {
  const inRange = d => !!d && d >= from && d <= to;
  const scopedOrders = orders.filter(o => inRange(reportDate(o)));
  const scopedTx = loyaltyTransactions.filter(t => inRange(t.businessDate));
  const days = dateKeysBetween(from, to);
  const dayMap = new Map(days.map(date => [date, {
    date, orders: 0, salesCents: 0, tipsCents: 0, specials: 0, free: 0, refundCount: 0, refundCents: 0
  }]));
  const cashMap = new Map();
  const paymentMap = new Map();
  const orderMap = new Map(scopedOrders.map(o => [String(o.id), o]));
  const totals = {
    salesCents: 0, paidOrders: 0, averageTicketCents: 0, tipsCents: 0, taxCents: 0,
    cashCents: 0, electronicCents: 0, specials: 0, free: 0, refundCount: 0, refundCents: 0
  };
  const byWindow = { breakfast: 0, lunch: 0, dinner: 0 };

  const ensureCashier = name => {
    const key = name || '(unknown)';
    if (!cashMap.has(key)) cashMap.set(key, { cashier: key, orders: 0, salesCents: 0, tipsCents: 0, specials: 0, free: 0, refundCount: 0, refundCents: 0 });
    return cashMap.get(key);
  };

  for (const o of scopedOrders) {
    const date = reportDate(o);
    const day = dayMap.get(date);
    const c = ensureCashier(o.cashier);
    if (o.status === 'refunded') {
      totals.refundCount++; totals.refundCents += number(o.totalCents);
      c.refundCount++; c.refundCents += number(o.totalCents);
      if (day) { day.refundCount++; day.refundCents += number(o.totalCents); }
      continue;
    }
    const total = number(o.totalCents);
    totals.paidOrders++; totals.salesCents += total; totals.tipsCents += number(o.tipCents); totals.taxCents += number(o.taxCents);
    if (o.tier === 'cash') totals.cashCents += total; else totals.electronicCents += total;
    c.orders++; c.salesCents += total; c.tipsCents += number(o.tipCents);
    if (day) { day.orders++; day.salesCents += total; day.tipsCents += number(o.tipCents); }
    const pmKey = o.paymentLabel || o.paymentMethod || '(unknown)';
    if (!paymentMap.has(pmKey)) paymentMap.set(pmKey, { label: pmKey, orders: 0, salesCents: 0 });
    const pm = paymentMap.get(pmKey); pm.orders++; pm.salesCents += total;
  }

  for (const t of scopedTx) {
    if (t.status !== 'completed') continue;
    const date = t.businessDate;
    const day = dayMap.get(date);
    const ord = orderMap.get(String(t.orderId));
    const c = ensureCashier(ord?.cashier || t.cashier);
    if (t.type === 'special') {
      totals.specials++;
      if (day) day.specials++;
      c.specials++;
      if (Object.prototype.hasOwnProperty.call(byWindow, t.mealWindow)) byWindow[t.mealWindow]++;
    } else if (t.type === 'free') {
      totals.free++;
      if (day) day.free++;
      c.free++;
    }
  }

  totals.averageTicketCents = totals.paidOrders ? Math.round(totals.salesCents / totals.paidOrders) : 0;
  const byDay = [...dayMap.values()].reverse();
  const byCashier = [...cashMap.values()].sort((a, b) => b.salesCents - a.salesCents || a.cashier.localeCompare(b.cashier));
  const byPayment = [...paymentMap.values()].sort((a, b) => b.salesCents - a.salesCents);
  const refundedOrders = scopedOrders.filter(o => o.status === 'refunded')
    .sort((a, b) => String(b.refundedAt || '').localeCompare(String(a.refundedAt || '')));
  return {
    range: { from, to, days: days.length },
    totals, byWindow, byDay, byCashier, byPayment, refundedOrders,
    replacements: Array.isArray(replacements) ? replacements : []
  };
}
