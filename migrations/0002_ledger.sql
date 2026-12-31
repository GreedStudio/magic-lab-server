-- 额度流水 + 支付码一次性。时间戳 Unix 秒。
-- 流水由 SQL trigger 记录，覆盖 首次赠送/生成扣减/退款/支付发放，
-- 每个动作以 (user_id, kind, ref) 唯一，重复动作会被 UNIQUE 拒绝并整体回滚。

CREATE TABLE credit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users (id),
  kind TEXT NOT NULL CHECK (kind IN ('signup', 'generate', 'refund', 'payment')),
  delta INTEGER NOT NULL,            -- 正为入账，负为扣减
  ref TEXT NOT NULL,                 -- 动作唯一引用（request_id:attempt_token / order_id / 'signup'）
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (user_id, kind, ref)
);
CREATE INDEX idx_credit_ledger_user ON credit_ledger (user_id, created_at);

-- 支付码一次性：成功提交 checkout 后置 1，防止重复使用。
ALTER TABLE orders ADD COLUMN code_used INTEGER NOT NULL DEFAULT 0;

-- 首次登录赠送（仅 INSERT 时触发；重复登录 DO NOTHING 不触发）。
CREATE TRIGGER ledger_signup AFTER INSERT ON users
BEGIN
  INSERT INTO credit_ledger (user_id, kind, delta, ref)
  VALUES (NEW.id, 'signup', NEW.credits, 'signup');
END;

-- 生成扣减：同一用户至多一个 processing，流水 ref = request_id:attempt_token。
-- 无 processing 的额度变动（如运维/测试直接改额）不产生流水。
CREATE TRIGGER ledger_generate AFTER UPDATE OF credits ON users
WHEN NEW.credits < OLD.credits
BEGIN
  INSERT INTO credit_ledger (user_id, kind, delta, ref)
  SELECT NEW.id, 'generate', NEW.credits - OLD.credits, request_id || ':' || attempt_token
  FROM spell_requests
  WHERE user_id = NEW.id AND status = 'processing';
END;

-- 退款：仅当存在 failed 且未退款的预占时触发，ref 绑定该次 attempt_token。
CREATE TRIGGER ledger_refund AFTER UPDATE OF credits ON users
WHEN NEW.credits > OLD.credits
  AND EXISTS (SELECT 1 FROM spell_requests WHERE user_id = NEW.id AND status = 'failed' AND refunded = 0)
BEGIN
  INSERT INTO credit_ledger (user_id, kind, delta, ref)
  SELECT NEW.id, 'refund', NEW.credits - OLD.credits, request_id || ':' || attempt_token
  FROM spell_requests
  WHERE user_id = NEW.id AND status = 'failed' AND refunded = 0;
END;

-- 支付发放：仅当存在 paid 且未入账的订单时触发，ref = order_id。
CREATE TRIGGER ledger_payment AFTER UPDATE OF credits ON users
WHEN NEW.credits > OLD.credits
  AND EXISTS (SELECT 1 FROM orders WHERE user_id = NEW.id AND status = 'paid' AND credited = 0)
BEGIN
  INSERT INTO credit_ledger (user_id, kind, delta, ref)
  SELECT NEW.id, 'payment', NEW.credits - OLD.credits, order_id
  FROM orders
  WHERE user_id = NEW.id AND status = 'paid' AND credited = 0;
END;