require('dotenv').config();

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || 'cb1e4f4ad4e9dc7f6e54bcad5d721367';
const DATABASE_ID = process.env.CLOUDFLARE_D1_DATABASE_ID || '4acae77d-50f4-4c64-a21a-11d90a9877dd';
const TOKEN = process.env.CLOUDFLARE_TOKEN;

function getBaseUrl() {
  return `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`;
}

/**
 * Run a parameterized SQL query against D1 via the REST API.
 * @param {string} sql
 * @param {Array} params
 * @returns {Promise<Array<object>>} rows
 */
async function query(sql, params = []) {
  if (!TOKEN) {
    throw new Error('Missing CLOUDFLARE_TOKEN environment variable');
  }
  const res = await fetch(getBaseUrl(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sql, params }),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    const msg = (data.errors || []).map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    throw new Error(`D1 query failed: ${msg}`);
  }
  const result = Array.isArray(data.result) ? data.result[0] : data.result;
  return (result && result.results) || [];
}

/**
 * Execute a batch of SQL statements (no return rows expected) in one request.
 * @param {Array<{sql: string, params?: Array}>} statements
 */
async function batch(statements) {
  if (!TOKEN) {
    throw new Error('Missing CLOUDFLARE_TOKEN environment variable');
  }
  const results = [];
  // D1 REST API's query endpoint accepts one statement per request; run sequentially.
  for (const { sql, params } of statements) {
    results.push(await query(sql, params || []));
  }
  return results;
}

module.exports = { query, batch, ACCOUNT_ID, DATABASE_ID };
