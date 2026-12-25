const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { once } = require('node:events');
const { Order, User } = require('./models');
const OrderAlert = require('./models/OrderAlert');

test('single and bulk payment updates enqueue paid orders only', async t => {
  const calls = [];
  t.mock.method(OrderAlert, 'findOrCreate', async options => calls.push(options.where));
  const qi = Order.sequelize.getQueryInterface();
  t.mock.method(qi, 'update', async row => [row, 1]);
  t.mock.method(qi, 'bulkUpdate', async () => 1);
  const order = Order.build({ id: 15, paymentStatus: 'pending' }, { isNewRecord: false, raw: true });
  await order.update({ paymentStatus: 'failed' });
  await order.update({ paymentStatus: 'paid' });
  await order.update({ orderStatus: 'processing' });
  await Order.update({ paymentStatus: 'paid' }, { where: { id: 16 } });
  await Order.update({ paymentStatus: 'refunded' }, { where: { id: 16 } });
  assert.deepEqual(calls, [{ orderId: 15 }, { orderId: 16 }]);
  assert.equal(OrderAlert.primaryKeyAttribute, 'orderId');
});

test('staff can read and acknowledge alerts without editing a customer order', async t => {
  process.env.JWT_SECRET = 'local-test';
  const app = express();
  app.use('/alerts', require('./routes/orderAlerts'));
  t.mock.method(User, 'findByPk', async role => ({ id: 7, role }));
  t.mock.method(OrderAlert, 'findAll', async opts => {
    assert.equal(opts.where.acceptedAt, null);
    assert.equal(opts.include[0].where.paymentStatus, 'paid');
    return [{ order: { id: 15 } }];
  });
  const update = t.mock.method(OrderAlert, 'update', async (values, opts) => {
    assert.deepEqual(opts.where, { orderId: '15', acceptedAt: null });
    assert.equal(values.acceptedBy, 7);
    assert.ok(values.acceptedAt instanceof Date);
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const request = (role, accept = false) => fetch('http://127.0.0.1:' + server.address().port +
    '/alerts' + (accept ? '/15/accept' : ''), {
    method: accept ? 'PUT' : 'GET',
    headers: role ? { Authorization: 'Bearer ' + jwt.sign({ id: role }, process.env.JWT_SECRET) } : {},
  });
  assert.equal((await request()).status, 401);
  assert.equal((await request('customer')).status, 403);
  assert.equal((await request('customer', true)).status, 403);
  assert.deepEqual(await (await request('store_manager')).json(), { alerts: [{ id: 15 }] });
  assert.equal((await request('admin', true)).status, 204);
  assert.equal(update.mock.callCount(), 1);
});
