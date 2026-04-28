require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const { pool } = require('./db/pool');
const { register } = require('./metrics');
const { contextMiddleware, errorResponse } = require('./middleware/context');
const { httpLogger } = require('./middleware/logger');
const orderRoutes = require('./routes/orders');

const openApiDocument = YAML.load('./openapi/order.openapi.yaml');

const app = express();
app.use(helmet());
app.use(express.json());
app.use(contextMiddleware);
app.use(httpLogger);

app.get('/health', async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok', service: process.env.SERVICE_NAME || 'order-service' });
});

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDocument));
app.use('/v1/orders', orderRoutes);

app.use((req, res) => {
  res.status(404).json({
    code: 'NOT_FOUND',
    message: 'Route does not exist',
    correlationId: req.correlationId
  });
});

app.use(errorResponse);

module.exports = app;
