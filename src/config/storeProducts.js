// src/config/storeProducts.js
//
// App Store / Google Play subscription product ids (create the same ids in
// App Store Connect and Play Console). Prices live in the stores; the
// settings prices are what LifeKit shows until the store price loads.
const PRODUCTS = {
  lifekit_helper_plus_monthly: { side: 'helper', tier: 'plus', period: 'monthly' },
  lifekit_helper_plus_yearly: { side: 'helper', tier: 'plus', period: 'yearly' },
  lifekit_helper_pro_monthly: { side: 'helper', tier: 'pro', period: 'monthly' },
  lifekit_helper_pro_yearly: { side: 'helper', tier: 'pro', period: 'yearly' },
  lifekit_plus_monthly: { side: 'newcomer', tier: 'plus', period: 'monthly' },
  lifekit_plus_yearly: { side: 'newcomer', tier: 'plus', period: 'yearly' },
};

const productInfo = (id) => PRODUCTS[String(id || '')] || null;

/** { helper: { plus: { monthly, yearly }, pro: {...} }, newcomer: { plus: {...} } } */
function productIdsBySide() {
  const out = { helper: {}, newcomer: {} };
  for (const [id, p] of Object.entries(PRODUCTS)) {
    out[p.side][p.tier] = out[p.side][p.tier] || {};
    out[p.side][p.tier][p.period] = id;
  }
  return out;
}

module.exports = { PRODUCTS, productInfo, productIdsBySide };
