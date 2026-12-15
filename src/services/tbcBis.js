// src/services/tbcBis.js
//
// TBC Bank Business Integration Services (BIS): Transfers and Accounts APIs.
// Docs: https://developers.tbcbank.ge (BIS). OAuth2 client credentials:
//   POST {base}/oauth/token, Basic base64(API key : API secret),
//   grant_type=client_credentials, scope="bab_accounts bab_transfers".
// The token lasts an hour and is reused until shortly before it expires.
//
// Env (test values only work on https://test-api.tbcbank.ge):
//   TBC_BIS_BASE_URL   https://test-api.tbcbank.ge | https://api.tbcbank.ge
//   TBC_BIS_API_KEY    the app's API key  (OAuth client_id)
//   TBC_BIS_API_SECRET the app's secret   (OAuth client_secret)
//   TBC_BIS_DEBIT_IBAN Rosclan's GEL account the payouts are paid from
//                      (test default: TBC's sandbox account)
const axios = require('axios');

const TEST_BASE = 'https://test-api.tbcbank.ge';
const TEST_DEBIT = 'GE29TB7777777777777777';
const MAX_BATCH = 1000;

const env = (k) => (process.env[k] || '').trim();
const base = () => (env('TBC_BIS_BASE_URL') || TEST_BASE).replace(/\/+$/, '');
const isTest = () => base() === TEST_BASE;
const isConfigured = () => !!(env('TBC_BIS_API_KEY') && env('TBC_BIS_API_SECRET'));
const debitIban = () => env('TBC_BIS_DEBIT_IBAN') || (isTest() ? TEST_DEBIT : '');

let token = null; // { value, until }

async function accessToken() {
  if (token && Date.now() < token.until) return token.value;
  const res = await axios.post(`${base()}/oauth/token`,
    'grant_type=client_credentials&scope=' + encodeURIComponent('bab_accounts bab_transfers'),
    {
      auth: { username: env('TBC_BIS_API_KEY'), password: env('TBC_BIS_API_SECRET') },
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', apikey: env('TBC_BIS_API_KEY') },
      timeout: 20000,
    });
  const ttl = Number(res.data?.expires_in) || 3600;
  token = { value: res.data.access_token, until: Date.now() + (ttl - 120) * 1000 };
  return token.value;
}

/** One API call with a fresh token; a 401 refreshes the token once. */
async function call(method, path, { data, params } = {}, retried = false) {
  try {
    const res = await axios({
      method,
      url: `${base()}${path}`,
      data,
      params,
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        apikey: env('TBC_BIS_API_KEY'),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 30000,
      validateStatus: (s) => s >= 200 && s < 300,
    });
    return res.data;
  } catch (err) {
    if (!retried && err.response?.status === 401) {
      token = null;
      return call(method, path, { data, params }, true);
    }
    throw bankError(err);
  }
}

/** Readable error from TBC's problem+json (title/detail/code/errors). */
function bankError(err) {
  const d = err.response?.data;
  const fieldErrors = d?.errors && typeof d.errors === 'object'
    ? Object.values(d.errors).flat().filter(Boolean).join('; ') : '';
  const msg = [d?.title, d?.detail, fieldErrors].filter(Boolean).join(' — ') || err.message;
  const e = new Error(`TBC: ${msg}`);
  e.status = err.response?.status || 502;
  e.code = d?.code || err.code || 'tbc_error';
  return e;
}

/** TBC accounts start GE..TB; other Georgian banks need the national transfer type. */
function transferTypeFor(iban) {
  return String(iban || '').replace(/\s/g, '').toUpperCase().slice(4, 6) === 'TB'
    ? 'TransferWithinBank'
    : 'TransferToOtherBankNationalCurrency';
}

const cleanIban = (iban) => String(iban || '').replace(/\s/g, '').toUpperCase();
const money = (n) => Math.round(Number(n) * 100) / 100;
// TBC limits: description 140, additionalDescription 210 characters.
const clip = (s, n) => String(s || '').slice(0, n);

/** Order for one payout inside a batch (positions start at 1). */
function batchOrder(p, position, description) {
  return {
    transferType: transferTypeFor(p.iban),
    documentNumber: position,
    position,
    amount: { amount: money(p.amount), currency: 'GEL' },
    description: clip(description, 140),
    additionalDescription: clip(`LifeKit payout ${p.id}`, 210),
    beneficiaryName: clip(p.holder_name, 140),
    creditAccount: { accountNumber: cleanIban(p.iban), accountCurrencyCode: 'GEL' },
  };
}

/**
 * Send one batch (max 1000 orders). `externalId` guards against sending the
 * same batch twice: if TBC already has it, its existing id is returned.
 */
async function createBatch({ externalId, name, orders }) {
  if (!orders.length) throw new Error('Empty batch');
  if (orders.length > MAX_BATCH) throw new Error(`A TBC batch holds at most ${MAX_BATCH} transfers`);
  const debit = debitIban();
  if (!debit) throw new Error('TBC_BIS_DEBIT_IBAN is not set');
  try {
    const r = await call('post', '/bab/v1/transfers/batch', {
      data: {
        batchName: clip(name, 100),
        batchTransferExternalId: externalId,
        debitAccount: { accountNumber: debit, accountCurrencyCode: 'GEL' },
        transferOrders: orders,
      },
    });
    return { bankBatchId: Number(r.batchTransferId), duplicate: false };
  } catch (err) {
    // Already sent earlier (e.g. a retry after a timeout): find it instead.
    if (/DUPLICAT/i.test(`${err.code} ${err.message}`)) {
      const found = await batchIdByExternal(externalId);
      if (found) return { bankBatchId: found, duplicate: true };
    }
    throw err;
  }
}

async function batchIdByExternal(externalId) {
  try {
    const r = await call('get', `/bab/v1/transfers/batch/${encodeURIComponent(externalId)}`);
    return Number(r.batchId) || null;
  } catch {
    return null;
  }
}

/** Batch status and per-transfer results, statuses normalised to lowercase. */
async function batchStatus(bankBatchId) {
  const r = await call('get', `/bab/v1/transfers/batch/${bankBatchId}/status`);
  return {
    status: String(r.status || '').toLowerCase(),
    transfers: (r.batchTransferData || []).map((t) => ({
      position: Number(t.position),
      transferId: t.transferId != null ? String(t.transferId) : null,
      status: String(t.transferStatus || '').toLowerCase(),
      error: t.failureReasonEn || t.errorDetailEN || null,
    })),
  };
}

/** One transfer (used to retry a failed payout on its own). */
async function createSingle({ externalId, payout, description }) {
  const order = {
    ...batchOrder(payout, 1, description),
    transferExternalId: externalId,
    debitAccount: { accountNumber: debitIban(), accountCurrencyCode: 'GEL' },
  };
  delete order.documentNumber;
  const r = await call('post', '/bab/v1/transfers/single', { data: { singleTransferOrders: [order] } });
  const ok = (r.succeeded || [])[0];
  if (!ok) {
    const failed = (r.failed || [])[0];
    throw Object.assign(new Error(`TBC: ${(failed?.errors || []).join('; ') || 'transfer rejected'}`), { status: 400 });
  }
  return { transferId: String(ok.transferId ?? ok.id) };
}

async function singleStatus(transferId) {
  const r = await call('get', `/bab/v1/transfers/single/${encodeURIComponent(transferId)}/status`);
  const t = r.singleTransferData || {};
  return {
    status: String(t.transferStatus || r.status || '').toLowerCase(),
    error: t.failureReasonEn || t.errorDetailEN || null,
  };
}

/** Debits/credits on our account between two dates (Accounts API). */
async function movements({ from, to, iban = debitIban() }) {
  const out = [];
  for (let page = 0; page < 20; page++) {
    const r = await call('get', '/bab/v1/accounts/movements', {
      params: {
        AccountNumber: iban, AccountCurrencyCode: 'GEL',
        PeriodFrom: `${from}T00:00:00`, PeriodTo: `${to}T23:59:59`,
        PageIndex: page, PageSize: 700,
      },
    });
    const rows = r.transactions || [];
    out.push(...rows);
    if (rows.length < 700) break;
  }
  return out;
}

async function balance(iban = debitIban()) {
  return call('get', `/bab/v1/accounts/${encodeURIComponent(iban)}/balances/GEL`);
}

// Status words TBC uses (lowercased). Anything else = still in progress.
const DONE = new Set(['finished', 'completed']);
const BAD = new Set(['failed', 'error', 'cancelled', 'deleted']);
const transferOutcome = (s) => (DONE.has(s) ? 'sent' : BAD.has(s) ? 'failed' : 'pending');
const batchIsFinal = (s) => ['finished', 'finished with errors', 'failed', 'cancelled', 'error'].includes(s);

module.exports = {
  isConfigured, isTest, debitIban, createBatch, batchStatus, batchIdByExternal,
  createSingle, singleStatus, movements, balance, batchOrder, transferTypeFor,
  transferOutcome, batchIsFinal, MAX_BATCH,
  _test: { reset: () => { token = null; } },
};
