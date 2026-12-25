const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

test('admin Interakt simulation uses only a fixed sample and fixed recipient', async t => {
  Object.assign(process.env, {
    JWT_SECRET: 'local-test', INTERAKT_API_KEY: 'fake', INTERAKT_TEST_PHONE: '+919876543210',
    RAZORPAY_KEY_SECRET: 'fake',
    INTERAKT_TEMPLATE_NEW_ORDER: 'new_order_admin',
    INTERAKT_TEMPLATE_ORDER_CONFIRMED: 'order_confirmed',
    PRIVATE_TEST_EMAIL: 'owner@example.com', PRIVATE_TEST_CODE: 'local-only-test-code',
  });
  const app = express();
  app.use(express.json());
  app.use('/orders', require('./routes/orders'));
  app.use('/payment', require('./routes/payment'));
  t.mock.method(require('./models').User, 'findByPk', async role => ({
    role: role === 'other' ? 'super_admin' : role, name: 'Test Owner', isActive: true,
    email: role === 'other' ? 'other@example.com' : 'owner@example.com',
  }));
  t.mock.method(require('./models').Product, 'findByPk', async () => ({
    id: 1, variants: [{ weight: '100g', price: 42 }],
  }));
  t.mock.method(require('./config/db'), 'query', () => assert.fail('Unexpected database call'));
  const sent = [];
  t.mock.method(require('https'), 'request', (options, callback) => {
    assert.equal(options.hostname, 'api.interakt.ai');
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = payload => sent.push(JSON.parse(payload));
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      res.emit('data', '{"result":true}');
      res.emit('end');
    };
    return req;
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const request = (role, body, path = '/orders/interakt-test') =>
    fetch('http://127.0.0.1:' + server.address().port + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json',
        ...(role && { Authorization: 'Bearer ' + jwt.sign({ id: role }, process.env.JWT_SECRET) }) },
      body: JSON.stringify(body),
    });
  const sample = { kind: 'confirmed' };
  assert.equal((await request(null, sample)).status, 401);
  for (const role of ['customer', 'store_manager']) assert.equal((await request(role, sample)).status, 403);
  for (const extra of [{ amount: 101 }, { phone: '9999999999' }, { orderId: 1 }, { kind: 'unknown' }]) {
    assert.equal((await request('admin', { ...sample, ...extra })).status, 400);
  }
  assert.equal((await request('admin', { orderId: 1, razorpay_order_id: 'order_mock_test',
    razorpay_payment_id: 'mock', razorpay_signature: 'mock' }, '/payment/verify')).status, 400);
  assert.equal(sent.length, 0);
  assert.deepEqual(await (await request('admin')).json(), { ready: true, ending: '3210', cartReady: true });
  const cartPath = '/orders/interakt-test/cart';
  const cart = { code: process.env.PRIVATE_TEST_CODE, items: [{ productId: 1, weight: '100g', quantity: 2 }] };
  assert.equal((await request('other')).status, 404);
  assert.equal((await request('other', sample)).status, 404);
  assert.equal((await request('other', cart, cartPath)).status, 404);
  assert.equal((await request('customer', cart, cartPath)).status, 403);
  assert.equal((await request('admin', { ...cart, code: 'wrong' }, cartPath)).status, 403);
  assert.equal(sent.length, 0);
  const result = await (await request('admin', { ...cart, phone: '9999999999' }, cartPath)).json();
  assert.equal(result.subtotal, 84);
  assert.match(result.orderNumber, /^TEST-/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].phoneNumber, '9876543210');
  assert.deepEqual(sent.pop().template.bodyValues, [result.orderNumber, 'Test Owner', '9876543210']);
  for (const kind of ['confirmed', 'team', 'started', 'completed', 'failed', 'shipped', 'event']) {
    assert.equal((await request(kind === 'event' ? 'super_admin' : 'admin', { kind })).status, 200);
  }
  assert.equal(sent.length, 7);
  for (const payload of sent.slice(0, 2)) {
    assert.equal(payload.template.name, 'new_order_admin');
    const [teamOrderId, ...customer] = payload.template.bodyValues;
    assert.match(teamOrderId, /^TEST-\d+$/);
    assert.deepEqual(customer, ['Admin Test', '9876543210']);
  }
  for (const payload of sent) assert.equal(payload.phoneNumber, '9876543210');
  assert.equal(sent[6].traits.amount, 100);
  assert.equal(sent[6].traits.isTest, true);
  t.mock.method(require('./utils/whatsapp'), 'sendWhatsAppTemplate', async () => {
    throw new Error("Number of Body's variable values (3) does not match the expected number of params (4)");
  });
  const mismatch = await request('admin', sample);
  assert.equal(mismatch.status, 502);
  assert.equal((await mismatch.json()).message,
    'Interakt template new_order_admin expects 4 body values. The test sent 3.');
  process.env.INTERAKT_API_KEY = '';
  assert.equal((await request('admin', sample)).status, 503);
});
