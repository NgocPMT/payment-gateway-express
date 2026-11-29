import { Router, type Express } from 'express';
import { authRouter } from './auth/index.js';
import { healthRouter } from './health/index.js';
import { ordersRouter } from './orders/index.js';
import { paymentsRouter } from './payments/index.js';
import { usersRouter } from './users/index.js';
import { webhooksRouter } from './webhooks/index.js';

export function registerRoutes(app: Express): void {
  const apiV1Router = Router();
  apiV1Router.use('/auth', authRouter);
  apiV1Router.use('/orders', ordersRouter);
  apiV1Router.use('/payments', paymentsRouter);
  apiV1Router.use('/users', usersRouter);
  apiV1Router.use('/webhooks', webhooksRouter);

  app.use(healthRouter);
  app.use('/api/v1', apiV1Router);
}
