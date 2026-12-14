import type { FastifyInstance } from 'fastify';
import { requireHuman } from '../auth.js';
import { getMyStats } from '../repo/stats.js';

export async function statsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireHuman);
  app.get<{ Querystring: { tz?: string } }>('/stats/me', async (req) => {
    const { tz } = req.query;
    return getMyStats(req.session!.user.id, typeof tz === 'string' && /^[a-z0-9_+./-]{1,64}$/i.test(tz) ? tz : undefined);
  });
}
