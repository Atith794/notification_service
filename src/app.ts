import { createServer } from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { Server } from 'socket.io';
import mongoose from 'mongoose';
import type { Config } from './config.js';
import { authenticate, type VerifyToken } from './auth.js';
import { DeliveryService, type NotificationServer } from './delivery.js';
import { DispatchService } from './dispatch.js';
import { AndroidFcmService, type FcmSender } from './fcm.js';
import { pushRoutes } from './push.js';
import { createRoutes } from './routes.js';
import { errorHandler, AppError } from './errors.js';

export function createRuntime(config: Config, verify: VerifyToken, options: { fcmSender?: FcmSender } = {}) {
  const fcm = new AndroidFcmService(config, options.fcmSender);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
  const allowed = new Set(config.ALLOWED_ORIGINS.split(',').map(value => value.trim()));
  const originAllowed = (origin: string | undefined) => !origin || allowed.has(origin);
  app.use(helmet());
  app.use(cors({ origin: (origin, callback) => callback(originAllowed(origin) ? null : new AppError(403, 'ORIGIN_DENIED', 'Origin not allowed'), originAllowed(origin)) }));
  app.use(express.json({ limit: '256kb' }));
  app.get('/health', (_req, res) => {
    const ready = mongoose.connection.readyState === 1;
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable' });
  });
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } } }));
  app.use('/api', authenticate(verify));
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 180, keyGenerator: req => req.principal!.userId,
    standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests for this user' } } }));
  const http = createServer(app);
  const io: NotificationServer = new Server(http, {
    cors: { origin: [...allowed] },
    // CORS alone does not restrict WebSocket handshakes.
    allowRequest: (req, callback) => callback(null, originAllowed(req.headers.origin)),
    maxHttpBufferSize: 16 * 1024,
    // Recovery is deliberately application-level; every reconnection is authenticated.
    serveClient: false,
  });
  const delivery = new DeliveryService(io, config, verify, fcm);
  const dispatch = new DispatchService(config, delivery);
  app.use('/api', fcm.routes());
  app.use('/api', pushRoutes(config));
  app.use('/api', createRoutes(config, dispatch, delivery));
  app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  app.use(errorHandler);

  let ticking: Promise<void> | undefined;
  const tick = (): Promise<void> => {
    if (ticking) return ticking;
    ticking = (async () => { await dispatch.recover(); await delivery.pumpOnlineUsers(); })()
      .catch(() => { console.error('Delivery worker failed; next interval will retry'); })
      .finally(() => { ticking = undefined; });
    return ticking;
  };
  const timer = setInterval(() => { void tick(); }, config.RETRY_INTERVAL_MS);
  timer.unref();
  return {
    app, http, io, delivery, dispatch, fcm, tick,
    async listen(port = config.PORT): Promise<number> {
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(port, () => { http.off('error', reject); resolve(); });
      });
      void tick();
      return (http.address() as { port: number }).port;
    },
    async close(): Promise<void> {
      clearInterval(timer);
      await new Promise<void>(resolve => io.close(() => resolve()));
      if (ticking) await ticking;
      await dispatch.drain();
      await delivery.drain();
      await fcm.close();
    },
  };
}
