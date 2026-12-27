const DAY_MS = 24 * 60 * 60 * 1000;
const TBILISI_MS = 4 * 60 * 60 * 1000; // UTC+4 all year

const dayNumber = (t) => Math.floor((new Date(t).getTime() + TBILISI_MS) / DAY_MS);

/**
 * Totals for the provider dashboard. chartData is income per Tbilisi day for
 * the last 7 days, oldest first; the last entry is today. A booking counts on
 * the day of the service.
 */
function providerStats(bookings, now = new Date()) {
  const chartData = Array(7).fill(0);
  const today = dayNumber(now);
  let totalEarnings = 0;
  for (const b of bookings || []) {
    const price = Number(b.total_price) || 0;
    totalEarnings += price;
    const index = 6 - (today - dayNumber(b.scheduled_time || b.created_at));
    if (index >= 0 && index <= 6) chartData[index] += price;
  }
  return { totalEarnings, completedJobs: (bookings || []).length, chartData };
}

/**
 * The provider's monthly statement lines. Only wallet bookings (before direct
 * payments) were paid through LifeKit: on a card booking the card pays just
 * LifeKit's fee. A late cancel earned the provider something only when LifeKit
 * held the money, so other late cancels are left out. Free Skill Swap sessions
 * involve no money, so they aren't on a money statement either.
 */
function statementLines(bookings) {
  return (bookings || [])
    .filter((b) => b.status !== 'late_cancelled' || b.payment_method === 'wallet')
    .filter((b) => Number(b.service_price ?? b.total_price) > 0)
    .map((b) => ({
      id: b.id,
      title: b.services?.title || null,
      date: b.scheduled_time,
      status: b.status,
      payment_method: b.payment_method,
      service_price: Number(b.service_price ?? b.total_price) || 0,
      paid_in_app: b.payment_method === 'wallet',
      payout_id: b.payout_id,
    }));
}

module.exports = { providerStats, statementLines };
