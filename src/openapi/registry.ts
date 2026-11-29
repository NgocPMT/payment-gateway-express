import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import './zod.js';
import { registerAuthOpenApi } from '../modules/auth/auth.openapi.js';
import { registerHealthOpenApi } from '../modules/health/health.openapi.js';
import { registerOrdersOpenApi } from '../modules/orders/orders.openapi.js';
import { registerPaymentsOpenApi } from '../modules/payments/payments.openapi.js';
import { registerUsersOpenApi } from '../modules/users/users.openapi.js';
import { registerWebhooksOpenApi } from '../modules/webhooks/webhooks.openapi.js';

export const registry = new OpenAPIRegistry();

registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

registerHealthOpenApi(registry);
registerAuthOpenApi(registry);
registerOrdersOpenApi(registry);
registerPaymentsOpenApi(registry);
registerUsersOpenApi(registry);
registerWebhooksOpenApi(registry);
