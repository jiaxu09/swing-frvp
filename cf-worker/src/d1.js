/**
 * D1 query helpers for the Worker, using the native `env.frvp_data` binding
 * (no HTTP round-trip needed inside Workers -- unlike the Node-side REST
 * client in lib/d1.js, which has to use the Cloudflare API over fetch).
 */

export async function find(env, table, filter = {}, options = {}) {
  const conditions = [];
  const params = [];
  for (const [key, value] of Object.entries(filter)) {
    conditions.push(`${key} = ?`);
    params.push(value);
  }
  // Optional raw SQL condition (e.g. a time-range cutoff) to avoid reading
  // a table's full history on every cron tick -- this is what was blowing
  // through the D1 daily read-row quota.
  if (options.extraWhere) {
    conditions.push(options.extraWhere);
    params.push(...(options.extraParams || []));
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  let orderClause = '';
  if (options.sort) {
    const [[col, dir]] = Object.entries(options.sort);
    orderClause = `ORDER BY ${col} ${dir === -1 ? 'DESC' : 'ASC'}`;
  }

  const limitClause = options.limit ? `LIMIT ${Number(options.limit)}` : '';
  const columns = options.columns ? options.columns.join(', ') : '*';

  const sql = `SELECT ${columns} FROM ${table} ${whereClause} ${orderClause} ${limitClause}`.trim();
  const stmt = env.frvp_data.prepare(sql).bind(...params);
  const { results } = await stmt.all();
  return results || [];
}

export async function findOne(env, table, filter = {}, options = {}) {
  const rows = await find(env, table, filter, { ...options, limit: 1 });
  return rows[0] || null;
}
