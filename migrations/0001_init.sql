-- Magic Lab 初始结构。时间戳一律为 Unix 秒（INTEGER）。
CREATE TABLE users (
  id TEXT PRIMARY KEY,              -- "<iss>|<sub>"，唯一平台身份
  iss TEXT NOT NULL,
  sub TEXT NOT NULL,
  username TEXT,
  credits INTEGER NOT NULL DEFAULT 40 CHECK (credits >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (iss, sub)
);

CREATE TABLE spell_requests (
  user_id TEXT NOT NULL REFERENCES users (id),
  request_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,       -- sha256(name|chant|remarks)，同 ID 不同内容 => 409
  status TEXT NOT NULL CHECK (status IN ('processing', 'succeeded', 'failed')),
  attempt_token TEXT NOT NULL,      -- 每次预占/重占随机生成，防迟到结果与重复退款
  lease_expires_at INTEGER NOT NULL,
  refunded INTEGER NOT NULL DEFAULT 0,
  spell_json TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, request_id)
);
CREATE INDEX idx_spell_requests_stale ON spell_requests (status, lease_expires_at);

CREATE TABLE libraries (
  user_id TEXT PRIMARY KEY REFERENCES users (id),
  revision INTEGER NOT NULL DEFAULT 0,
  entries_json TEXT NOT NULL DEFAULT '[]',
  slots_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE orders (
  order_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id),
  code TEXT NOT NULL UNIQUE,        -- 一次性随机支付码
  amount TEXT NOT NULL,             -- "10.00" LDC
  credits INTEGER NOT NULL,         -- 20 次
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'expired')),
  trade_no TEXT UNIQUE,             -- LDC 平台流水号，全局唯一防重放
  credited INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);
CREATE INDEX idx_orders_user ON orders (user_id, created_at);

CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);