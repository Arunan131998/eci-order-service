const { createHash } = require('crypto');
const express = require('express');
const { pool } = require('../db/pool');
const { ordersPlacedTotal } = require('../metrics');

const router = express.Router();

function parsePagination(query) {
  const page = Math.max(parseInt(query.page || '1', 10), 1);
  const limit = Math.min(Math.max(parseInt(query.limit || '10', 10), 1), 100);
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

function bankersRound(value, decimals = 2) {
  const factor = 10 ** decimals;
  const n = Number(value) * factor;
  const floorValue = Math.floor(n);
  const diff = n - floorValue;
  if (Math.abs(diff - 0.5) < Number.EPSILON * 1000) {
    return (floorValue % 2 === 0 ? floorValue : floorValue + 1) / factor;
  }
  return Math.round(n) / factor;
}

function buildTotalsSignature(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function safeFetch(url, options = {}) {
  const response = await fetch(url, options);
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const json = await response.json();
    return { ok: response.ok, status: response.status, data: json };
  }
  return { ok: response.ok, status: response.status, data: null };
}

async function loadOrderWithItems(orderId) {
  const orderResult = await pool.query('SELECT * FROM orders WHERE order_id = $1', [orderId]);
  if (!orderResult.rows.length) {
    return null;
  }
  const items = await pool.query(
    `SELECT order_item_id, product_id, sku, product_name, quantity, unit_price, line_total
     FROM order_items WHERE order_id = $1 ORDER BY created_at ASC`,
    [orderId]
  );
  return { ...orderResult.rows[0], items: items.rows };
}

async function resolveRefundPaymentId(orderId, correlationId) {
  const paymentsResponse = await safeFetch(
    `${process.env.PAYMENT_BASE_URL}/v1/payments?order_id=${encodeURIComponent(orderId)}&limit=100`,
    {
      method: 'GET',
      headers: { 'x-correlation-id': correlationId }
    }
  );

  if (!paymentsResponse.ok || !paymentsResponse.data || !Array.isArray(paymentsResponse.data.items)) {
    return null;
  }

  const refundPayment = paymentsResponse.data.items.find(
    (payment) => payment.operation_type === 'REFUND' && payment.status === 'REFUNDED'
  );

  return refundPayment ? refundPayment.payment_id : null;
}

router.get('/', async (req, res, next) => {
  const { page, limit, offset } = parsePagination(req.query);
  const params = [];
  const filters = [];

  if (req.query.customer_id) {
    params.push(req.query.customer_id);
    filters.push(`customer_id = $${params.length}`);
  }
  if (req.query.order_status) {
    params.push(req.query.order_status);
    filters.push(`order_status = $${params.length}`);
  }
  if (req.query.payment_status) {
    params.push(req.query.payment_status);
    filters.push(`payment_status = $${params.length}`);
  }

  const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  try {
    const countQuery = `SELECT COUNT(*)::INT AS total FROM orders ${whereClause}`;
    const dataQuery = `
      SELECT * FROM orders
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;
    const totalResult = await pool.query(countQuery, params);
    const dataResult = await pool.query(dataQuery, [...params, limit, offset]);
    return res.json({ page, limit, total: totalResult.rows[0].total, items: dataResult.rows });
  } catch (error) {
    return next(error);
  }
});

router.post('/', async (req, res, next) => {
  const idempotencyKey = req.header('Idempotency-Key');
  if (!idempotencyKey) {
    return next({ status: 400, code: 'VALIDATION_ERROR', message: 'Idempotency-Key header is required' });
  }

  const { customer_id, items, shipping_charge, payment_method, carrier } = req.body;
  if (!customer_id || !Array.isArray(items) || !items.length) {
    return next({ status: 400, code: 'VALIDATION_ERROR', message: 'customer_id and non-empty items are required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT order_id FROM order_idempotency WHERE idempotency_key = $1',
      [idempotencyKey]
    );
    if (existing.rows.length) {
      await client.query('COMMIT');
      const replayOrder = await loadOrderWithItems(existing.rows[0].order_id);
      return res.status(200).json(replayOrder);
    }

    const pricingResponse = await safeFetch(`${process.env.CATALOG_BASE_URL}/v1/products/pricing/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-correlation-id': idempotencyKey
      },
      body: JSON.stringify({ items })
    });

    if (!pricingResponse.ok || !pricingResponse.data || !Array.isArray(pricingResponse.data.items)) {
      return next({ status: 502, code: 'CATALOG_UNAVAILABLE', message: 'Failed to resolve pricing from catalog' });
    }

    const pricingMap = new Map(pricingResponse.data.items.map((item) => [item.sku, item]));
    const enrichedItems = [];

    for (const item of items) {
      const pricing = pricingMap.get(item.sku);
      if (!pricing || !pricing.found || !pricing.is_active) {
        return next({ status: 400, code: 'INVALID_SKU', message: `SKU ${item.sku} not found or inactive` });
      }
      const lineTotal = bankersRound(Number(pricing.unit_price) * Number(item.quantity));
      enrichedItems.push({
        sku: item.sku,
        product_id: pricing.product_id,
        quantity: Number(item.quantity),
        unit_price: bankersRound(Number(pricing.unit_price)),
        line_total: lineTotal
      });
    }

    const subTotal = bankersRound(enrichedItems.reduce((sum, item) => sum + item.line_total, 0));
    const shipCharge = bankersRound(Number(shipping_charge ?? 40));
    const discountAmount = bankersRound(0);
    const taxAmount = bankersRound(subTotal * 0.05);
    const orderTotal = bankersRound(subTotal + taxAmount + shipCharge - discountAmount);

    const totalsSignature = buildTotalsSignature({
      items: enrichedItems.map((item) => ({ sku: item.sku, quantity: item.quantity, unit_price: item.unit_price })),
      taxAmount,
      shipCharge,
      discountAmount,
      orderTotal
    });

    const insertedOrder = await client.query(
      `INSERT INTO orders (customer_id, order_status, payment_status, order_total, tax_amount, shipping_charge, discount_amount, totals_signature)
       VALUES ($1, 'PENDING', 'PENDING', $2, $3, $4, $5, $6)
       RETURNING *`,
      [customer_id, orderTotal, taxAmount, shipCharge, discountAmount, totalsSignature]
    );

    const orderId = insertedOrder.rows[0].order_id;

    for (const item of enrichedItems) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, sku, product_name, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [orderId, item.product_id, item.sku, null, item.quantity, item.unit_price, item.line_total]
      );
    }

    const reserveResponse = await safeFetch(`${process.env.INVENTORY_BASE_URL}/v1/inventory/reserve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `${idempotencyKey}-reserve`,
        'x-correlation-id': idempotencyKey
      },
      body: JSON.stringify({
        order_id: orderId,
        reservation_ttl_seconds: 900,
        items: items.map((item) => ({ sku: item.sku, quantity: item.quantity }))
      })
    });

    if (!reserveResponse.ok || !reserveResponse.data || reserveResponse.data.status !== 'FULLY_RESERVED') {
      await client.query(
        `UPDATE orders
         SET order_status = 'CANCELLED', payment_status = 'PENDING', updated_at = NOW()
         WHERE order_id = $1`,
        [orderId]
      );
      await client.query(
        `INSERT INTO order_idempotency (idempotency_key, order_id)
         VALUES ($1, $2)`,
        [idempotencyKey, orderId]
      );
      await client.query('COMMIT');
      return next({ status: 409, code: 'INSUFFICIENT_STOCK', message: 'Unable to reserve inventory for order' });
    }

    const paymentResponse = await safeFetch(`${process.env.PAYMENT_BASE_URL}/v1/payments/charge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `${idempotencyKey}-charge`,
        'x-correlation-id': idempotencyKey
      },
      body: JSON.stringify({
        order_id: orderId,
        amount: orderTotal,
        method: payment_method || 'CARD'
      })
    });

    if (!paymentResponse.ok || !paymentResponse.data || paymentResponse.data.status !== 'SUCCESS') {
      await safeFetch(`${process.env.INVENTORY_BASE_URL}/v1/inventory/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-correlation-id': idempotencyKey },
        body: JSON.stringify({ order_id: orderId, reason: 'PAYMENT_FAILED' })
      });

      await client.query(
        `UPDATE orders
         SET order_status = 'CANCELLED', payment_status = 'FAILED', updated_at = NOW()
         WHERE order_id = $1`,
        [orderId]
      );

      await safeFetch(`${process.env.NOTIFICATION_BASE_URL}/v1/notifications/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-correlation-id': idempotencyKey },
        body: JSON.stringify({ event_type: 'PAYMENT_FAILED', order_id: orderId, customer_id })
      });

      await client.query(
        `INSERT INTO order_idempotency (idempotency_key, order_id)
         VALUES ($1, $2)`,
        [idempotencyKey, orderId]
      );
      await client.query('COMMIT');
      return next({ status: 402, code: 'PAYMENT_FAILED', message: 'Payment failed for order' });
    }

    let shipmentId = null;
    const shipmentResponse = await safeFetch(`${process.env.SHIPPING_BASE_URL}/v1/shipments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `${idempotencyKey}-ship`,
        'x-correlation-id': idempotencyKey
      },
      body: JSON.stringify({ order_id: orderId, carrier: carrier || 'ECI_EXPRESS' })
    });

    if (shipmentResponse.ok && shipmentResponse.data) {
      shipmentId = shipmentResponse.data.shipment_id;
    }

    await client.query(
      `UPDATE orders
       SET order_status = 'CONFIRMED',
           payment_status = 'SUCCESS',
           payment_id = $2,
           shipment_id = $3,
           updated_at = NOW()
       WHERE order_id = $1`,
      [orderId, paymentResponse.data.payment_id, shipmentId]
    );

    await client.query(
      `INSERT INTO order_idempotency (idempotency_key, order_id)
       VALUES ($1, $2)`,
      [idempotencyKey, orderId]
    );

    await safeFetch(`${process.env.NOTIFICATION_BASE_URL}/v1/notifications/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-correlation-id': idempotencyKey },
      body: JSON.stringify({ event_type: 'ORDER_CONFIRMED', order_id: orderId, customer_id })
    });

    ordersPlacedTotal.inc();
    await client.query('COMMIT');

    const responseOrder = await loadOrderWithItems(orderId);
    return res.status(201).json(responseOrder);
  } catch (error) {
    await client.query('ROLLBACK');
    return next(error);
  } finally {
    client.release();
  }
});

router.get('/:orderId', async (req, res, next) => {
  try {
    const order = await loadOrderWithItems(req.params.orderId);
    if (!order) {
      return next({ status: 404, code: 'ORDER_NOT_FOUND', message: 'Order not found' });
    }
    return res.json(order);
  } catch (error) {
    return next(error);
  }
});

router.post('/:orderId/cancel', async (req, res, next) => {
  const { orderId } = req.params;
  const idempotencyKey = req.header('Idempotency-Key') || `cancel-${orderId}`;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query('SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
    if (!orderResult.rows.length) {
      return next({ status: 404, code: 'ORDER_NOT_FOUND', message: 'Order not found' });
    }

    const order = orderResult.rows[0];
    if (order.order_status === 'CANCELLED') {
      if (order.payment_status === 'REFUNDED') {
        const reconciledRefundPaymentId = await resolveRefundPaymentId(orderId, idempotencyKey);
        if (reconciledRefundPaymentId && reconciledRefundPaymentId !== order.payment_id) {
          await client.query(
            `UPDATE orders
             SET payment_id = $2,
                 updated_at = NOW()
             WHERE order_id = $1`,
            [orderId, reconciledRefundPaymentId]
          );
        }
      }

      await client.query('COMMIT');
      const existing = await loadOrderWithItems(orderId);
      return res.json(existing);
    }

    let updatedPaymentStatus = order.payment_status;
    let updatedPaymentId = order.payment_id;

    if (order.payment_status === 'SUCCESS' && order.payment_id) {
      const refundResponse = await safeFetch(`${process.env.PAYMENT_BASE_URL}/v1/payments/${order.payment_id}/refund`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': `${idempotencyKey}-refund`,
          'x-correlation-id': idempotencyKey
        },
        body: JSON.stringify({ amount: order.order_total })
      });

      if (refundResponse.ok && refundResponse.data) {
        updatedPaymentStatus = 'REFUNDED';
        if (refundResponse.data.payment_id) {
          updatedPaymentId = refundResponse.data.payment_id;
        }
      }
    }

    if (updatedPaymentStatus === 'REFUNDED' && (!updatedPaymentId || updatedPaymentId === order.payment_id)) {
      const reconciledRefundPaymentId = await resolveRefundPaymentId(orderId, idempotencyKey);
      if (reconciledRefundPaymentId) {
        updatedPaymentId = reconciledRefundPaymentId;
      }
    }

    await safeFetch(`${process.env.INVENTORY_BASE_URL}/v1/inventory/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-correlation-id': idempotencyKey },
      body: JSON.stringify({ order_id: orderId, reason: 'ORDER_CANCELLED' })
    });

    await client.query(
      `UPDATE orders
       SET order_status = 'CANCELLED',
           payment_status = $2,
           payment_id = $3,
           updated_at = NOW()
       WHERE order_id = $1`,
      [orderId, updatedPaymentStatus, updatedPaymentId]
    );

    await client.query('COMMIT');

    // Fire cancellation notification (non-blocking)
    safeFetch(`${process.env.NOTIFICATION_BASE_URL}/v1/notifications/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-correlation-id': idempotencyKey },
      body: JSON.stringify({ event_type: 'ORDER_CANCELLED', order_id: orderId, customer_id: order.customer_id })
    }).catch(() => {});

    const cancelled = await loadOrderWithItems(orderId);
    return res.json(cancelled);
  } catch (error) {
    await client.query('ROLLBACK');
    return next(error);
  } finally {
    client.release();
  }
});

router.post('/:orderId/events/payment', async (req, res, next) => {
  const { orderId } = req.params;
  const { payment_id, payment_status } = req.body;
  if (!payment_id || !payment_status) {
    return next({ status: 400, code: 'VALIDATION_ERROR', message: 'payment_id and payment_status are required' });
  }

  try {
    await pool.query(
      `UPDATE orders
       SET payment_id = $2,
           payment_status = $3,
           updated_at = NOW()
       WHERE order_id = $1`,
      [orderId, payment_id, payment_status]
    );
    return res.status(202).json({ accepted: true });
  } catch (error) {
    return next(error);
  }
});

router.post('/:orderId/events/shipment', async (req, res, next) => {
  const { orderId } = req.params;
  const { shipment_id, shipment_status } = req.body;
  if (!shipment_id || !shipment_status) {
    return next({ status: 400, code: 'VALIDATION_ERROR', message: 'shipment_id and shipment_status are required' });
  }

  try {
    let orderStatus = null;
    if (shipment_status === 'SHIPPED') {
      orderStatus = 'PARTIALLY_SHIPPED';
    }
    if (shipment_status === 'DELIVERED') {
      orderStatus = 'DELIVERED';
    }
    if (shipment_status === 'CANCELLED') {
      orderStatus = 'CANCELLED';
    }

    await pool.query(
      `UPDATE orders
       SET shipment_id = $2,
           order_status = COALESCE($3, order_status),
           updated_at = NOW()
       WHERE order_id = $1`,
      [orderId, shipment_id, orderStatus]
    );

    // When shipment is marked SHIPPED, convert reserved inventory into shipped inventory movement
    if (shipment_status === 'SHIPPED') {
      safeFetch(`${process.env.INVENTORY_BASE_URL}/v1/inventory/ship`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-correlation-id': req.correlationId || orderId },
        body: JSON.stringify({ order_id: orderId, shipment_id })
      }).catch(() => {});
    }

    // If shipment was cancelled after packing, release reserved/shipped stock
    if (shipment_status === 'CANCELLED') {
      safeFetch(`${process.env.INVENTORY_BASE_URL}/v1/inventory/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-correlation-id': req.correlationId || orderId },
        body: JSON.stringify({ order_id: orderId, reason: 'SHIPMENT_CANCELLED' })
      }).catch(() => {});
    }

    return res.status(202).json({ accepted: true });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;