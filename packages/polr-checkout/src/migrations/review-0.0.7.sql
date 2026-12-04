WITH balances AS (
  SELECT order_id, sum(amount) FILTER (WHERE status = 'completed') AS completed,
         sum(amount) FILTER (WHERE status = 'pending') AS pending
  FROM polr_refund GROUP BY order_id
)
SELECT o.id, 'order balance or payment state disagrees with ledger' AS reason
FROM polr_order o LEFT JOIN balances b ON b.order_id = o.id
WHERE o.amount <= 0 OR o.subtotal <= 0 OR o.refunded_amount NOT BETWEEN 0 AND o.amount
   OR o.refunded_amount <> coalesce(b.completed, 0)
   OR o.refunded_amount + coalesce(b.pending, 0) > o.amount
   OR (o.status IN ('paid','refunded','partially_refunded')) <> (o.paid_at IS NOT NULL)
   OR (o.status = 'refunded') <> (o.refunded_amount = o.amount)
   OR (o.status = 'partially_refunded') <> (o.refunded_amount BETWEEN 1 AND o.amount - 1)
   OR o.status NOT IN ('pending','paid','failed','returned','cancelled','expired','partially_refunded','refunded')
UNION ALL
SELECT r.id, 'refund identity, state or amount disagrees with order'
FROM polr_refund r LEFT JOIN polr_order o ON o.id = r.order_id
WHERE o.id IS NULL OR r.provider_id <> o.provider_id OR r.currency <> o.currency
   OR r.amount <= 0 OR r.amount > o.amount OR r.status NOT IN ('pending','completed','rejected')
   OR (r.status IN ('pending','completed') AND o.paid_at IS NULL)
UNION ALL
SELECT id, 'verify historical refund submission with operator'
FROM polr_refund WHERE status IN ('rejected','pending') AND provider_data ? 'error'
UNION ALL
SELECT id, 'verify zero transaction identifier with operator'
FROM polr_order WHERE provider_transaction_id = '0'
  AND NOT (status = 'failed' AND paid_at IS NULL AND error IS NOT DISTINCT FROM 'Przelewy24 reported no payment')
UNION ALL
SELECT id, 'duplicate operator transaction identifier'
FROM (SELECT id, count(*) OVER (PARTITION BY provider_id, provider_transaction_id) AS n
      FROM polr_order WHERE provider_transaction_id IS NOT NULL AND provider_transaction_id <> '0') t
WHERE n > 1
UNION ALL
SELECT e.id, 'verify outstanding fulfillment for order ' || o.id
FROM polr_webhook_event e JOIN polr_order o
  ON o.provider_id = e.provider_id AND o.id = coalesce(e.payload->>'sessionId', e.payload->>'orderId')
WHERE o.paid_at IS NOT NULL AND e.status IN ('failed','processing')
ORDER BY id, reason
