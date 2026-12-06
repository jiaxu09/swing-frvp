CREATE TABLE IF NOT EXISTS klines (
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  time INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL,
  close_time INTEGER,
  PRIMARY KEY (symbol, timeframe, time)
);

CREATE INDEX IF NOT EXISTS idx_klines_symbol_tf_time ON klines (symbol, timeframe, time);

CREATE TABLE IF NOT EXISTS symbols (
  id TEXT PRIMARY KEY,
  symbol TEXT,
  source TEXT,
  sort_order INTEGER
);

CREATE TABLE IF NOT EXISTS frvp_snapshots (
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  time INTEGER NOT NULL,
  vah REAL,
  val REAL,
  poc REAL,
  PRIMARY KEY (symbol, timeframe, time)
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT NOT NULL,
  time INTEGER NOT NULL,
  country TEXT,
  importance INTEGER,
  title TEXT,
  updated_at INTEGER,
  PRIMARY KEY (id, time)
);

CREATE INDEX IF NOT EXISTS idx_calendar_time ON calendar_events (time);

CREATE TABLE IF NOT EXISTS exchange_balances (
  symbol TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS etf_flows (
  symbol TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
