require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const { pool } = require('../src/db/pool');

function datasetPath() {
  return process.env.ECI_DATASET_DIR || path.resolve(__dirname, '..', 'data');
}

function loadCsv(fileName) {
  const filePath = path.join(datasetPath(), fileName);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset file not found: ${filePath}`);
  }

  const content = fs.readFileSync(filePath, 'utf8');
  return parse(content, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true
  });
}

function hashSignature(orderId) {
  return `seed-signature-${orderId}`;
}

async function seedOrdersAndItems() {
  const orders = loadCsv('eci_orders_indian.csv');
  const orderItems = loadCsv('eci_order_items_indian.csv');

  for (const row of orders) {
    await pool.query(
      `INSERT INTO orders
       (order_id, customer_id, order_status, payment_status, order_total, tax_amount, shipping_charge, discount_amount, totals_signature, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 0, 0, 0, $6, COALESCE($7::timestamp, NOW()), NOW())
       ON CONFLICT (order_id) DO NOTHING`,
      [
        row.order_id,
        String(row.customer_id),
        row.order_status || 'PENDING',
        row.payment_status || 'PENDING',
        Number(row.order_total || 0),
        hashSignature(row.order_id),
        row.created_at || null
      ]
    );
  }

  for (const row of orderItems) {
    const quantity = Number(row.quantity || 0);
    const unitPrice = Number(row.unit_price || 0);
    const lineTotal = quantity * unitPrice;
    await pool.query(
      `INSERT INTO order_items
       (order_item_id, order_id, product_id, sku, product_name, quantity, unit_price, line_total, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, NULL, $4, $5, $6, NOW())`,
      [
        row.order_id,
        String(row.product_id),
        String(row.sku),
        quantity,
        unitPrice,
        lineTotal
      ]
    );
  }

  console.log(`Seeded orders rows processed: ${orders.length}`);
  console.log(`Seeded order_items rows processed: ${orderItems.length}`);
}

async function run() {
  try {
    await seedOrdersAndItems();
  } finally {
    await pool.end();
  }
}

run().catch((error) => {
  console.error('Order seed failed:', error.message);
  process.exit(1);
});
