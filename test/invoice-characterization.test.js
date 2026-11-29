const assert = require('node:assert/strict');
const test = require('node:test');

const invoice = require('../lib/invoice');
const orderRoutes = require('../routes/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');
const store = require('../lib/store');

test('printed invoice matches the billed total and GST for an HSN-priced order', () => {
  const order = {
    id: 1009,
    items: [{ id: 6, sku: 'DRY-001', name: 'Ghee', hsn: '0405', price: 450, qty: 1 }],
    subtotal: 450, discount: 0, tax: 54, total: 504
  };

  const { total, tax, cgst, sgst, rows } = invoice.computeInvoiceFigures(order);
  assert.deepEqual({ total, tax, cgst, sgst, rate: rows[0].gstPercent, lineTax: rows[0].lineTax }, {
    total: 504, tax: 54, cgst: 27, sgst: 27, rate: 12, lineTax: 54
  });

  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹504\.00/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹54\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('checkout apportions a capped coupon before applying each HSN GST rate', () => {
  const items = [
    { id: 1, name: 'Rice', hsn: '1006', price: 300, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 1400, qty: 1 }
  ];

  const { lines, ...totals } = pricing.computeTotals(items, 'SAVE10');

  assert.deepEqual(totals, {
    subtotal: 2000, discount: 150, taxable: 1850, tax: 183.15,
    cgst: 91.58, sgst: 91.57, total: 2033.15
  });
  assert.deepEqual(lines, [
    {
      id: 1, name: 'Rice', hsn: '1006', gstPercent: 5,
      gross: 600, discount: 45, taxable: 555, tax: 27.75, net: 582.75
    },
    {
      id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12,
      gross: 1400, discount: 105, taxable: 1295, tax: 155.4, net: 1450.4
    }
  ]);
});

test('a placed order and its invoice agree on HSN rates and a capped coupon', (t) => {
  const db = {
    nextOrderId: 42,
    products: [
      { id: 1, sku: 'TEST-RICE', name: 'Rice', hsn: '1006', price: 300, stock: 10 },
      { id: 2, sku: 'TEST-GHEE', name: 'Ghee', hsn: '0405', price: 1400, stock: 10 }
    ],
    orders: []
  };
  t.mock.method(store, 'read', () => db);
  const write = t.mock.method(store, 'write', () => {});
  const request = {
    method: 'POST',
    url: '/orders',
    body: { items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }], coupon: ' save10 ' }
  };
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; }
  };

  orderRoutes.handle(request, response, (error) => {
    assert.fail(error || 'Order route did not handle the request');
  });

  assert.equal(response.statusCode, 201);
  assert.equal(write.mock.callCount(), 1);
  const [order] = write.mock.calls[0].arguments[0].orders;
  assert.deepEqual(response.body, order);
  const { subtotal, discount, tax, total, coupon } = order;
  assert.deepEqual({ subtotal, discount, tax, total, coupon }, {
    subtotal: 2000, discount: 150, tax: 183.15, total: 2033.15, coupon: 'SAVE10'
  });

  const { rows, ...figures } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, {
    subtotal: 2000, discount: 150, tax: 183.15, cgst: 91.58, sgst: 91.57, total: 2033.15
  });
  assert.deepEqual(rows.map(({ hsn, gstPercent, lineTax }) => ({ hsn, gstPercent, lineTax })), [
    { hsn: '1006', gstPercent: 5, lineTax: 27.75 },
    { hsn: '0405', gstPercent: 12, lineTax: 155.4 }
  ]);

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹183\.15/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2033\.15/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice accepts percentage, decimal, and zero GST rates as checkout does', () => {
  const items = [5, 0.05, 0].map((gstRate) => ({ price: 100, qty: 1, hsn: '0405', gstRate }));

  const checkoutTaxes = pricing.computeTotals(items, '').lines.map((line) => line.tax);
  const invoiceTaxes = invoice.computeInvoiceFigures({ items }).rows.map((row) => row.lineTax);

  assert.deepEqual(checkoutTaxes, [5, 5, 0]);
  assert.deepEqual(invoiceTaxes, [5, 5, 0]);
});

test('invoice excludes a below-minimum flat coupon and an inactive percentage coupon', () => {
  const items = [{ price: 100, qty: 1, hsn: '2106' }];

  for (const coupon of ['FLAT50', 'DIWALI20']) {
    assert.equal(pricing.computeTotals(items, coupon).discount, 0, coupon);
    const { discount, tax, total } = invoice.computeInvoiceFigures({ items, coupon });
    assert.deepEqual({ discount, tax, total }, { discount: 0, tax: 18, total: 118 }, coupon);
  }
});

test('invoice GST total sums the rounded line taxes just as checkout does', () => {
  const items = [1, 2, 3].map((id) => ({ id, price: 0.1, qty: 1, hsn: '2106' }));
  const checkout = pricing.computeTotals(items, '');
  const printed = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(printed.rows.map((row) => row.lineTax), [0.02, 0.02, 0.02]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.06, 0.03, 0.03, 0.36]);
  assert.deepEqual([checkout.tax, checkout.cgst, checkout.sgst, checkout.total], [0.06, 0.03, 0.03, 0.36]);
});

test('GST reconciliation skips cancelled orders and sums the absolute total differences', () => {
  const items = [{ price: 100, qty: 1, hsn: '2106' }];
  const orders = [
    { id: 1, items, subtotal: 100, discount: 0, tax: 5, total: 105, status: 'completed' },
    { id: 2, items, subtotal: 100, discount: 0, tax: 20, total: 120, status: 'pending' },
    { id: 3, items, subtotal: 100, discount: 0, tax: 18, total: 118, status: 'completed' },
    { id: 4, items, subtotal: 100, discount: 0, tax: 0, total: 100, status: 'cancelled' }
  ];

  const { rows, ...summary } = reports.getGstReconciliation({ orders });

  assert.deepEqual(summary, { totalChecked: 3, mismatchCount: 2, totalDelta: 15 });
  assert.deepEqual(rows.map(({ orderId, delta, matched }) => ({ orderId, delta, matched })), [
    { orderId: 1, delta: 13, matched: false },
    { orderId: 2, delta: -2, matched: false },
    { orderId: 3, delta: 0, matched: true }
  ]);
});

test('CURRENT BEHAVIOUR: a GST-only difference counts in reconciliation but shows no invoice warning', () => {
  const order = {
    id: 5, items: [{ price: 100, qty: 1, hsn: '2106' }],
    subtotal: 100, discount: 0, tax: 17, total: 118
  };

  const report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  assert.deepEqual(
    [report.rows[0].ledgerTax, report.rows[0].invoiceTax, report.rows[0].matched],
    [17, 18, false]
  );
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});
