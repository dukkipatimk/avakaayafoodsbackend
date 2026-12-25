const express = require('express');
const { Op } = require('sequelize');
const router = express.Router();
const sequelize = require('../config/db');
const { Order, OrderItem, OrderStatusHistory, Product, ProductVariant, User, LeadSession } = require('../models');
const { protect, adminOnly, staffOnly, optionalAuth } = require('../middleware/auth');
const { SHIPPING_ZONES } = require('./shipping');
const { getPaymentMethods } = require('./settings');
const { loadCombo, priceBundle } = require('../utils/comboPricing');

// Recalculate shipping for an order after its items change.
// Mirrors POST /api/shipping/calculate — zone-based flat rates with India free-shipping.
function recalcShipping(zoneKey, method, subtotal, fallback) {
  const zone = SHIPPING_ZONES[zoneKey];
  if (!zone) return Number(fallback) || 0;            // unknown zone — keep existing cost
  const m = method === 'express' ? 'express' : 'standard';
  let cost = zone[m]?.rate ?? zone.standard.rate;
  if (zoneKey === 'india' && zone.freeAbove && subtotal >= zone.freeAbove) cost = 0;
  return cost;
}

// Create an order, allocating a unique orderNumber.
//
// The number is derived from the HIGHEST existing AKF##### value, not the row
// count. A count-based scheme (count + 1001) collides the moment any order is
// deleted — the count drops below the max number in use, so the next generated
// value duplicates an existing one and the unique constraint on orderNumber
// throws SequelizeUniqueConstraintError on every subsequent checkout. We also
// retry on the rare race where two concurrent checkouts grab the same number.
async function createOrderWithUniqueNumber(payload) {
  const [rows] = await sequelize.query(
    "SELECT MAX(CAST(SUBSTRING(orderNumber, 4) AS UNSIGNED)) AS maxNum FROM orders WHERE orderNumber LIKE 'AKF%'"
  );
  let next = Math.max(1000, Number(rows?.[0]?.maxNum) || 1000) + 1;

  for (let attempt = 0; attempt < 50; attempt++) {
    const orderNumber = `AKF${String(next).padStart(5, '0')}`;
    try {
      return await Order.create({ ...payload, orderNumber });
    } catch (err) {
      // Only swallow a duplicate-orderNumber collision; bump and retry.
      if (err.name === 'SequelizeUniqueConstraintError') { next++; continue; }
      throw err;
    }
  }
  throw new Error('Could not allocate a unique order number after 50 attempts');
}

async function priceCart(items) {
  const orderItems = [];
  for (const item of items) {
    const product = await Product.findByPk(item.productId, {
      include: [{ model: ProductVariant, as: 'variants' }],
    });
    if (!product) continue;
    const variant = product.variants.find((v) => v.weight === item.weight);
    if (!variant) continue;

    const quantity = Math.max(1, parseInt(item.quantity, 10) || 1);
    const isHamperItem = item.bundleType === 'hamper' && item.bundleId;
    const isComboItem = item.bundleType === 'combo' && item.bundleId && item.comboId;
    orderItems.push({
      productId:     product.id,
      name:          product.name,
      image:         product.thumbnail,
      variantWeight: variant.weight,
      variantPrice:  variant.price,
      quantity,
      price:         Number(variant.price) * quantity,
      bundleId:      isHamperItem || isComboItem ? String(item.bundleId).slice(0, 120) : null,
      bundleType:    isHamperItem ? 'hamper' : isComboItem ? 'combo' : null,
      bundleLabel:   isHamperItem ? 'Custom Gift Hamper' : null,
      // Not persisted — only used to look the combo up a few lines below.
      comboId:       isComboItem ? item.comboId : null,
      customization: isHamperItem ? {
        personalMessage: String(item.customization?.personalMessage || '').trim().slice(0, 200),
        styleInstructions: String(item.customization?.styleInstructions || '').trim().slice(0, 300),
      } : null,
    });
  }

  if (orderItems.length === 0)
    return { error: 'No valid products found. Please refresh and try again.' };

  // ── Combo pricing ──────────────────────────────────────────────────────
  // Everything above is priced at catalogue rate. Combo bundles are re-priced
  // here from the Combo record, so the discount is decided by the server and
  // the browser cannot name its own price.
  const comboBundles = new Map();
  orderItems.forEach((line) => {
    if (line.bundleType !== 'combo') return;
    if (!comboBundles.has(line.bundleId)) comboBundles.set(line.bundleId, []);
    comboBundles.get(line.bundleId).push(line);
  });

  for (const lines of comboBundles.values()) {
    const comboId = lines[0].comboId;
    // Every line in one bundle must name the same combo.
    if (lines.some((l) => String(l.comboId) !== String(comboId))) {
      return { error: 'Combo contents do not match. Please rebuild it.' };
    }
    const combo = await loadCombo(comboId);
    if (!combo) return { error: 'That combo is no longer available.' };

    const result = priceBundle(combo, lines);
    if (!result.ok) return { error: result.reason };

    // Swap the catalogue-priced lines for the combo-priced ones.
    result.lines.forEach((priced, index) => {
      const target = orderItems.indexOf(lines[index]);
      if (target !== -1) orderItems[target] = priced;
    });
  }
  // comboId was only a lookup key — never a column on order_items.
  orderItems.forEach((line) => { delete line.comboId; });

  return { orderItems };
}

const privateTests = require('./interaktTest');
router.use('/alerts', require('./orderAlerts'));
router.use('/interakt-test', protect, adminOnly, privateTests(priceCart));

// @POST /api/orders — guest checkout allowed (optionalAuth). A logged-in user's
// id is attached when a token is present; guests order with phone + address only.
router.post('/', optionalAuth, async (req, res) => {
  // step is updated as we move through the flow so a thrown error tells us
  // exactly where it died, even if the error message itself is generic.
  let step = 'start';
  try {
    console.log('[ORDER] received', {
      userId: req.user?.id,
      itemCount: Array.isArray(req.body?.items) ? req.body.items.length : 0,
      paymentMethod: req.body?.paymentMethod,
      country: req.body?.shippingAddress?.country,
    });
    const {
      items, shippingAddress, billingAddress, shippingCost, shippingMethod,
      currency, paymentMethod, couponCode, discount, guestEmail, leadSessionId, subtotal, total,
    } = req.body;

    // Validate required fields
    if (!items || items.length === 0)
      return res.status(400).json({ success: false, message: 'No items in order' });
    // Phone + a complete delivery address are mandatory for everyone (guest or
    // logged in). Email is optional. India needs pincode + state.
    if (!shippingAddress || typeof shippingAddress !== 'object')
      return res.status(400).json({ success: false, message: 'Shipping address is required' });
    const addrRequired = ['fullName', 'phone', 'line1', 'city', 'country'];
    if (shippingAddress.country === 'India') addrRequired.push('pincode', 'state');
    for (const f of addrRequired) {
      if (!String(shippingAddress[f] || '').trim())
        return res.status(400).json({ success: false, message: `Delivery ${f.replace(/([A-Z])/g, ' $1').toLowerCase()} is required` });
    }
    if (subtotal === undefined || Number.isNaN(subtotal) || subtotal < 0)
      return res.status(400).json({ success: false, message: 'Invalid subtotal' });
    if (total === undefined || Number.isNaN(total) || total < 0)
      return res.status(400).json({ success: false, message: 'Invalid total' });

    // Billing is optional. Store it only when a distinct address with at least
    // a line1 was provided; null means "billing same as shipping".
    const normalizedBilling =
      billingAddress && String(billingAddress.line1 || '').trim()
        ? billingAddress
        : null;

    // Reject a checkout method the admin has disabled.
    step = 'getPaymentMethods';
    const chosenMethod = paymentMethod || 'razorpay';
    if (['razorpay', 'cod', 'upi'].includes(chosenMethod)) {
      const enabledMethods = await getPaymentMethods();
      if (!enabledMethods[chosenMethod]) {
        return res.status(400).json({ success: false, message: `${chosenMethod.toUpperCase()} is currently unavailable. Please choose another payment method.` });
      }
    }

    step = 'buildOrderItems';
    const { orderItems, error } = await priceCart(items);
    if (error) return res.status(400).json({ success: false, message: error });

    const ZONE_MAP = {
      'India': 'india', 'United States': 'usa', 'United Kingdom': 'uk',
      'Singapore': 'singapore', 'Australia': 'australia', 'Malaysia': 'malaysia',
    };
    const zone = ZONE_MAP[shippingAddress?.country] || 'other';
    const verifiedSubtotal = orderItems.reduce((sum, item) => sum + Number(item.price), 0);
    const verifiedDiscount = Math.max(0, Math.min(Number(discount) || 0, verifiedSubtotal));
    const verifiedShippingCost = Math.max(0, Number(shippingCost) || 0);
    const verifiedTotal = verifiedSubtotal - verifiedDiscount + verifiedShippingCost;

    // COD = "placed" immediately; online payment methods stay "awaiting_payment"
    // until Razorpay confirms via /verify or /callback. This prevents a stale
    // "placed" status sitting on orders that never completed payment.
    const isCod = paymentMethod === 'cod';
    const initialStatus = isCod ? 'placed' : 'awaiting_payment';

    step = 'Order.create';
    const order = await createOrderWithUniqueNumber({
      userId:         req.user?.id,
      guestEmail:     guestEmail || shippingAddress?.email,
      shippingAddress,
      billingAddress: normalizedBilling,
      shippingZone:   zone,
      shippingCost:   verifiedShippingCost,
      shippingMethod: shippingMethod || 'standard',
      subtotal:       verifiedSubtotal,
      discount:       verifiedDiscount,
      couponCode,
      total:          verifiedTotal,
      currency:       currency || 'INR',
      paymentMethod:  paymentMethod || 'razorpay',
      orderStatus:    initialStatus,
    });

    step = 'OrderItem.bulkCreate';
    await OrderItem.bulkCreate(orderItems.map((i) => ({ ...i, orderId: order.id })));
    step = 'OrderStatusHistory.create';
    await OrderStatusHistory.create({
      orderId: order.id,
      status: initialStatus,
      note: isCod ? 'Order placed (Cash on Delivery)' : 'Order saved — awaiting payment',
    });

    step = 'LeadSession.update';
    if (leadSessionId) {
      await LeadSession.update({
        orderId: order.id,
        stage: 'order',
        status: isCod ? 'converted' : 'hot',
        name: shippingAddress?.fullName,
        email: guestEmail || shippingAddress?.email,
        phone: shippingAddress?.phone,
        country: shippingAddress?.country,
        region: shippingAddress?.state || shippingAddress?.country,
        city: shippingAddress?.city,
        cartValue: verifiedTotal,
        lastEventType: 'order_created',
        lastEventAt: new Date(),
      }, { where: { sessionId: leadSessionId } });
    }

    step = 'incrementSoldCount';
    for (const item of orderItems) {
      await Product.increment('soldCount', { by: item.quantity, where: { id: item.productId } });
    }

    step = 'reloadOrder';
    const fullOrder = await Order.findByPk(order.id, {
      include: [
        { model: OrderItem, as: 'items' },
        { model: OrderStatusHistory, as: 'statusHistory' },
      ],
    });

    // Notifications fire after payment success (see routes/payment.js → notifyOrderPaid),
    // not here, so customers don't get a "confirmed" email before paying.

    console.log('[ORDER] created', order.orderNumber, 'id', order.id);
    res.status(201).json({ success: true, order: fullOrder });
  } catch (err) {
    // Sequelize wraps the real database error: the generic err.message is often
    // unhelpful ("Validation error"), while the actual cause — e.g. "Unknown
    // column 'bundleId' in 'field list'" — lives on err.parent / err.original.
    const dbError = err.parent || err.original || {};
    console.error('[ORDER_ERROR]', {
      step,                               // which stage of the flow threw
      name: err.name,
      message: err.message,
      // Underlying MySQL error details:
      dbCode: dbError.code,               // e.g. ER_BAD_FIELD_ERROR
      dbErrno: dbError.errno,
      sqlMessage: dbError.sqlMessage,     // e.g. Unknown column 'bundleId' ...
      sql: err.sql || dbError.sql,
      // Sequelize validation errors (one entry per failing field):
      validation: Array.isArray(err.errors)
        ? err.errors.map((e) => `${e.path}: ${e.message}`)
        : undefined,
      stack: err.stack,
    });
    res.status(500).json({
      success: false,
      message: (dbError.sqlMessage || err.message) || 'Order creation failed',
      step,
      error: process.env.NODE_ENV === 'development' ? err.toString() : undefined,
    });
  }
});

// @GET /api/orders/my
// Includes guest orders placed with the account's email: checkout needs no
// account, so a customer who orders first and signs up later would otherwise
// find their list empty. Another account's orders never match (userId: null).
router.get('/my', protect, async (req, res) => {
  try {
    const email = String(req.user.email || '').trim().toLowerCase();
    const mine = [{ userId: req.user.id }];
    if (email) {
      mine.push({
        userId: null,
        [Op.or]: [
          sequelize.where(sequelize.literal('LOWER(TRIM(`Order`.`guestEmail`))'), email),
          // A literal, not fn(): Sequelize escapes '$' in fn() string arguments to
          // '$$' and only undoes that for bound queries, which this is not.
          sequelize.where(sequelize.literal("LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(`Order`.`shippingAddress`, '$.email'))))"), email),
        ],
      });
    }
    const orders = await Order.findAll({
      where: { [Op.or]: mine },
      order: [['createdAt', 'DESC']],
      include: [{
        model: OrderItem, as: 'items',
        include: [{ model: Product, as: 'product', attributes: ['name', 'images', 'slug', 'thumbnail', 'isVeg'] }],
      }],
    });
    res.json({ success: true, orders });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @GET /api/orders/summary?days=14 — the day-by-day takings.
//
// Must stay above '/:id': Express matches in declaration order, and '/:id'
// happily accepts the word 'summary' as an order id — which is how this
// endpoint spent its first outing answering 404 "Order not found".
//
// Takings are for owners, not for whoever is packing today: adminOnly rather
// than staffOnly, so a store manager working the orders list cannot read the
// shop's revenue. Enforced here, not merely hidden in the UI.
router.get('/summary', protect, adminOnly, require('./orderSummary').summaryHandler);

// @GET /api/orders/:id
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const order = await Order.findByPk(req.params.id, {
      include: [
        {
          model: OrderItem, as: 'items',
          include: [{ model: Product, as: 'product', attributes: ['name', 'images', 'slug'] }],
        },
        { model: OrderStatusHistory, as: 'statusHistory' },
        { model: User, as: 'user', attributes: ['name', 'email', 'phone'], required: false },
      ],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @GET /api/orders — staff: all orders
router.get('/', protect, staffOnly, async (req, res) => {
  try {
    const { page = 1, limit = 20, status } = req.query;
    // `status` may be a single value or a comma-separated list (for grouped tabs).
    // With no status we hide orders that were never placed (payment not completed).
    const statusList = status ? String(status).split(',').map(s => s.trim()).filter(Boolean) : [];
    const where = statusList.length
      ? { orderStatus: { [Op.in]: statusList } }
      : { orderStatus: { [Op.ne]: 'awaiting_payment' } };
    const { count: total, rows: orders } = await Order.findAndCountAll({
      where,
      order: [['createdAt', 'DESC']],
      limit:  parseInt(limit),
      offset: (parseInt(page) - 1) * parseInt(limit),
      include: [
        { model: User, as: 'user', attributes: ['name', 'email'] },
        // Only to tell whether a delivered order arrived within its window.
        { model: OrderStatusHistory, as: 'statusHistory', required: false, attributes: ['status', 'timestamp'] },
      ],
      distinct: true,
    });
    // Whether each order is running late, decided here so every screen reads the
    // same rule rather than inventing its own from the dates.
    const { lateness } = require('./orderSummary');
    const rows = orders.map((o) => {
      const j = o.toJSON();
      const l = lateness(j);
      return { ...j, late: l.late, daysLate: l.daysLate, dueBy: l.dueBy };
    });
    res.json({ success: true, orders: rows, total });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @PUT /api/orders/:id/status — staff (admin + store manager)
router.put('/:id/status', protect, staffOnly, async (req, res) => {
  try {
    const { status, trackingNumber, trackingUrl, note } = req.body;
    const updates = { orderStatus: status };
    if (trackingNumber) updates.trackingNumber = trackingNumber;
    if (trackingUrl)    updates.trackingUrl    = trackingUrl;

    await Order.update(updates, { where: { id: req.params.id } });
    await OrderStatusHistory.create({
      orderId: req.params.id,
      status,
      note: note || `Status updated to ${status}`,
    });

    const order = await Order.findByPk(req.params.id, {
      include: [{ model: OrderStatusHistory, as: 'statusHistory' }],
    });

    if (status === 'shipped') {
      try {
        const { sendEmail, orderShippedEmail }            = require('../utils/email');
        const { sendWhatsAppTemplate, orderShippedTemplate } = require('../utils/whatsapp');
        const addr    = order.shippingAddress;
        const emailTo = order.guestEmail || addr?.email;
        if (emailTo)
          sendEmail({ to: emailTo, subject: `Your Order #${order.orderNumber} Has Shipped`, html: orderShippedEmail(order) }).catch(() => {});
        if (addr?.phone) {
          sendWhatsAppTemplate({ phone: addr.phone, country: addr.country, ...orderShippedTemplate(order) })
            .catch((e) => console.error('WhatsApp (shipped) failed:', e.message));
        }
      } catch (e) {}

      // Notify the ERP so online sales draw down its stock ledger. Fire-and-forget:
      // never blocks or fails the order update. The ERP dedupes by orderNumber, so
      // re-emitting the same shipped status won't double-deduct.
      if (process.env.OPS_WEBHOOK_URL && process.env.OPS_WEBHOOK_SECRET) {
        (async () => {
          try {
            const items = await OrderItem.findAll({ where: { orderId: order.id } });
            const payload = {
              externalOrderRef: order.orderNumber,
              channel: 'website',
              items: items.map((it) => ({ externalRef: String(it.productId), weight: it.variantWeight, quantity: it.quantity })),
            };
            await fetch(process.env.OPS_WEBHOOK_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': process.env.OPS_WEBHOOK_SECRET },
              body: JSON.stringify(payload),
            });
          } catch (e) { console.error('ERP webhook (order-shipped) failed:', e.message); }
        })();
      }
    }

    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @PUT /api/orders/:id/payment — staff: record / update payment details
router.put('/:id/payment', protect, staffOnly, async (req, res) => {
  try {
    const { paymentStatus, paymentMethod, paymentId, note } = req.body;
    const VALID_STATUS = ['pending', 'paid', 'failed', 'refunded'];
    const VALID_METHOD = ['icici', 'razorpay', 'cod', 'upi', 'cash', 'bank_transfer'];

    const order = await Order.findByPk(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const updates = {};
    if (paymentStatus !== undefined) {
      if (!VALID_STATUS.includes(paymentStatus)) return res.status(400).json({ success: false, message: 'Invalid payment status' });
      updates.paymentStatus = paymentStatus;
    }
    if (paymentMethod !== undefined) {
      if (!VALID_METHOD.includes(paymentMethod)) return res.status(400).json({ success: false, message: 'Invalid payment method' });
      updates.paymentMethod = paymentMethod;
    }
    if (paymentId !== undefined) updates.paymentId = String(paymentId).trim().slice(0, 255) || null;
    if (!Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'No payment fields provided' });
    }

    await order.update(updates);
    const summary = [
      updates.paymentStatus && `status=${updates.paymentStatus}`,
      updates.paymentMethod && `method=${updates.paymentMethod}`,
      'paymentId' in updates && `ref=${updates.paymentId || '—'}`,
    ].filter(Boolean).join(', ');
    await OrderStatusHistory.create({
      orderId: order.id,
      status: order.orderStatus,
      note: note || `Payment details updated (${summary})`,
    });

    const fresh = await Order.findByPk(order.id, {
      include: [{ model: OrderStatusHistory, as: 'statusHistory' }],
    });
    res.json({ success: true, order: fresh });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @PUT /api/orders/:id — staff: edit order line items (add / remove / change qty)
// Body: { items: [{ id?, productId, weight, quantity }] }
//   • items with `id`        → existing line items kept (original unit price preserved)
//   • items without `id`     → newly added line items (priced from the current variant)
//   • existing items omitted → removed from the order
// Subtotal, shipping and total are recalculated server-side; the response includes a
// `summary` with the before/after totals and the difference.
router.put('/:id', protect, staffOnly, async (req, res) => {
  try {
    const order = await Order.findByPk(req.params.id, {
      include: [{ model: OrderItem, as: 'items' }],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0)
      return res.status(400).json({ success: false, message: 'An order must have at least one item' });

    const existingById = {};
    order.items.forEach((i) => { existingById[i.id] = i; });

    const finalItems = [];
    for (const it of items) {
      const qty = Math.max(1, parseInt(it.quantity) || 1);

      if (it.id && existingById[it.id]) {
        // Existing line item — preserve its original unit price.
        const ex = existingById[it.id];
        finalItems.push({
          id:            ex.id,
          productId:     ex.productId,
          name:          ex.name,
          image:         ex.image,
          variantWeight: ex.variantWeight,
          variantPrice:  ex.variantPrice,
          quantity:      qty,
          price:         Number(ex.variantPrice) * qty,
          bundleId:      ex.bundleId,
          bundleType:    ex.bundleType,
          bundleLabel:   ex.bundleLabel,
          customization: ex.customization,
        });
      } else {
        // Newly added line item — price from the current product variant.
        const product = await Product.findByPk(it.productId, {
          include: [{ model: ProductVariant, as: 'variants' }],
        });
        if (!product) continue;
        const variant = product.variants.find((v) => v.weight === it.weight);
        if (!variant) continue;
        finalItems.push({
          productId:     product.id,
          name:          product.name,
          image:         product.thumbnail,
          variantWeight: variant.weight,
          variantPrice:  variant.price,
          quantity:      qty,
          price:         Number(variant.price) * qty,
        });
      }
    }

    if (finalItems.length === 0)
      return res.status(400).json({ success: false, message: 'No valid products found for this order' });

    // Recalculate money — discount & tax are left untouched, shipping is re-derived.
    const previousTotal = Number(order.total);
    const subtotal      = finalItems.reduce((s, i) => s + Number(i.price), 0);
    const discount      = Number(order.discount) || 0;
    const tax           = Number(order.tax) || 0;
    const shippingCost  = recalcShipping(order.shippingZone, order.shippingMethod, subtotal, order.shippingCost);
    const total         = subtotal - discount + tax + shippingCost;
    const difference    = total - previousTotal;

    // Persist the new item set.
    const keptIds = finalItems.filter((i) => i.id).map((i) => i.id);
    await OrderItem.destroy({
      where: { orderId: order.id, id: { [Op.notIn]: keptIds.length ? keptIds : [0] } },
    });
    for (const i of finalItems) {
      if (i.id) {
        await OrderItem.update({ quantity: i.quantity, price: i.price }, { where: { id: i.id } });
      } else {
        await OrderItem.create({ ...i, orderId: order.id });
      }
    }

    await order.update({ subtotal, shippingCost, total });
    await OrderStatusHistory.create({
      orderId: order.id,
      status:  order.orderStatus,
      note:    `Items edited by ${req.user.name} — total ₹${previousTotal.toFixed(2)} → `
             + `₹${total.toFixed(2)} (${difference >= 0 ? '+' : '−'}₹${Math.abs(difference).toFixed(2)})`,
    });

    const fullOrder = await Order.findByPk(order.id, {
      include: [
        { model: OrderItem, as: 'items' },
        { model: OrderStatusHistory, as: 'statusHistory' },
      ],
    });

    res.json({
      success: true,
      order:   fullOrder,
      summary: { previousTotal, newTotal: total, difference, subtotal, shippingCost },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
