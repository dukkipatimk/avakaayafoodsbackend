const router = require('express').Router();
const { Op } = require('sequelize');
const { protect, staffOnly } = require('../middleware/auth');
const OrderAlert = require('../models/OrderAlert');

router.use(protect, staffOnly, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/', async (req, res) => {
  try {
    const rows = await OrderAlert.findAll({
      where: { acceptedAt: null },
      attributes: ['orderId'],
      include: [{
        association: 'order', required: true,
        attributes: ['id', 'orderNumber', 'currency', 'total'],
        where: { paymentStatus: 'paid', orderStatus: { [Op.in]: ['placed', 'confirmed'] } },
      }],
      order: [['createdAt', 'ASC'], ['orderId', 'ASC']],
      limit: 50,
    });
    res.json({ alerts: rows.map(row => row.order) });
  } catch {
    res.status(500).json({ message: 'Unable to check order alerts.' });
  }
});

router.put('/:id/accept', async (req, res) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) return res.sendStatus(400);
  try {
    // The first acknowledgement wins across all staff dashboards.
    await OrderAlert.update({ acceptedAt: new Date(), acceptedBy: req.user.id }, {
      where: { orderId: req.params.id, acceptedAt: null },
    });
    res.sendStatus(204);
  } catch {
    res.status(500).json({ message: 'Unable to accept order alert.' });
  }
});

module.exports = router;
