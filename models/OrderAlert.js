const { DataTypes } = require('sequelize');
const sequelize = require('../config/db');
const Order = require('./Order');

const OrderAlert = sequelize.define('OrderAlert', {
  orderId: { type: DataTypes.INTEGER, primaryKey: true },
  acceptedAt: DataTypes.DATE,
  acceptedBy: DataTypes.INTEGER,
}, {
  tableName: 'order_alerts',
  updatedAt: false,
  indexes: [{ fields: ['acceptedAt', 'createdAt'] }],
});
OrderAlert.belongsTo(Order, { as: 'order', foreignKey: 'orderId', onDelete: 'CASCADE' });

// One row per paid order. Repeated gateway callbacks must never reopen an alert.
async function enqueue(orderId, options) {
  try {
    await OrderAlert.findOrCreate({ where: { orderId }, transaction: options.transaction });
  } catch (error) {
    // A dashboard failure must not interrupt payment confirmation or WhatsApp.
    console.error('Could not queue paid order alert', orderId, error.message);
  }
}

Order.afterSave((order, options) => {
  if (order.paymentStatus === 'paid' && order.changed('paymentStatus')) {
    return enqueue(order.id, options);
  }
});

// Razorpay verification uses Order.update with a single order ID.
Order.afterBulkUpdate(options => {
  const id = options.where?.id;
  if (options.attributes?.paymentStatus === 'paid' && ['number', 'string'].includes(typeof id)) {
    return enqueue(id, options);
  }
});

module.exports = OrderAlert;
