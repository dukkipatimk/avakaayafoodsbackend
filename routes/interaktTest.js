const crypto = require('node:crypto');
const wa = require('../utils/whatsapp');
const { interaktRequest } = require('../utils/interakt');

// Mounted behind protect + adminOnly. Never accept an order, amount or phone from the browser.
function recipient() {
  const raw = process.env.INTERAKT_TEST_PHONE || '';
  return raw.replace(/[ ()-]/g, '').match(/^(?:\+?91|0)?([6-9]\d{9})$/)?.[1];
}

module.exports = function privateTests(priceCart) {
  const router = require('express').Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const owner = process.env.PRIVATE_TEST_EMAIL?.trim().toLowerCase();
    if (!owner || !req.user.isActive || req.user.email?.trim().toLowerCase() !== owner) {
      return res.sendStatus(404);
    }
    next();
  });

  router.post('/cart', async (req, res) => {
    const phone = recipient();
    const expected = Buffer.from(process.env.PRIVATE_TEST_CODE || '');
    const { code, items } = req.body || {};
    if (!phone || !process.env.INTERAKT_API_KEY || expected.length < 16) return res.sendStatus(503);
    if (typeof code !== 'string' || Buffer.byteLength(code) !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(code), expected)) {
      return res.status(403).json({ message: 'Invalid test code.' });
    }
    if (!Array.isArray(items) || !items.length || items.some(i => !i?.productId || !i.weight)) {
      return res.status(400).json({ message: 'Check your cart items.' });
    }
    try {
      const { orderItems, error } = await priceCart(items);
      if (error || orderItems.length !== items.length) {
        return res.status(400).json({ message: error || 'Some cart items are unavailable.' });
      }
      const orderNumber = 'TEST-' + crypto.randomUUID().slice(0, 8).toUpperCase();
      const subtotal = orderItems.reduce((sum, item) => sum + Number(item.price), 0);
      const template = wa.newOrderTemplate({
        orderNumber, shippingAddress: { fullName: req.user.name, phone },
      });
      await wa.sendWhatsAppTemplate({ phone, country: 'India', ...template });
      res.json({ orderNumber, subtotal });
    } catch {
      res.status(502).json({ message: 'Test could not be confirmed. Check WhatsApp before retrying.' });
    }
  });

  router.get('/', (req, res) => {
    const phone = recipient();
    res.json({
      cartReady: Boolean(phone && process.env.INTERAKT_API_KEY && process.env.PRIVATE_TEST_CODE?.length >= 16),
      ready: Boolean(phone && process.env.INTERAKT_API_KEY),
      ending: phone?.slice(-4),
    });
  });

  router.post('/', async (req, res) => {
    const phone = recipient();
    if (!phone || !process.env.INTERAKT_API_KEY) {
      return res.status(503).json({ message: 'Check INTERAKT_API_KEY and INTERAKT_TEST_PHONE.' });
    }
    const { kind } = req.body || {};
    if (typeof kind !== 'string' || Object.keys(req.body).length !== 1) {
      return res.status(400).json({ message: 'Only a test type is allowed.' });
    }
    const total = 100;
    const orderNumber = 'TEST-' + Date.now();
    const lead = { name: 'Admin Test', phone, country: 'India', cartValue: total, source: 'Admin test' };
    const order = {
      orderNumber, total, currency: 'INR', paymentMethod: 'Test', paymentStatus: 'paid',
      shippingAddress: { fullName: lead.name, phone, country: 'India', line1: 'TEST - do not dispatch' },
      items: [{ name: 'Test item', variantWeight: '100 g', quantity: 1 }],
    };
    const templates = {
      // Older dashboards send "confirmed" for the default order test.
      confirmed: () => wa.newOrderTemplate(order),
      team: () => wa.newOrderTemplate(order),
      shipped: () => wa.orderShippedTemplate(order),
      started: () => wa.checkoutStartedTemplate(lead),
      completed: () => wa.checkoutCompletedTemplate(lead, orderNumber),
      failed: () => wa.checkoutFailedTemplate(lead, 'Simulated failure'),
    };
    let payload;
    try {
      if (kind === 'event') {
        await interaktRequest('/v1/public/track/events/', {
          countryCode: '+91', phoneNumber: phone,
          event: process.env.INTERAKT_EVENT_ORDER_PLACED || 'Order Placed',
          traits: { orderNumber, amount: total, currency: order.currency, paymentStatus: 'paid',
            paymentMethod: 'Test', itemCount: 1, items: 'Test item (100 g) x1', city: '', state: '', isTest: true },
        });
      } else if (Object.hasOwn(templates, kind)) {
        payload = templates[kind]();
        await wa.sendWhatsAppTemplate({ phone, country: lead.country, ...payload });
      } else {
        return res.status(400).json({ message: 'Unknown test type.' });
      }
      res.json({ message: 'Interakt accepted the test. Check delivery in Interakt.' });
    } catch (err) {
      console.error('[Interakt test]', kind, err.message);
      const mismatch = /number of body.*?expected number of params\s*\((\d+)\)/i.exec(err.message);
      if (payload && mismatch) {
        return res.status(502).json({
          message: `Interakt template ${payload.template} expects ${mismatch[1]} body values. The test sent ${payload.bodyValues.length}.`,
        });
      }
      res.status(502).json({ message: 'Test could not be confirmed. Check Interakt and the server logs before retrying.' });
    }
  });

  return router;
};
