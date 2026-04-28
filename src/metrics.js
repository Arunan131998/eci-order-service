const client = require('prom-client');

client.collectDefaultMetrics();

const ordersPlacedTotal = new client.Counter({
  name: 'orders_placed_total',
  help: 'Total number of confirmed orders'
});

module.exports = {
  register: client.register,
  ordersPlacedTotal
};
