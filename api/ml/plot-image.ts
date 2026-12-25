/**
 * GET /api/ml/plot-image?name=correlations
 *
 * Proxy for private Vercel Blob plot images. Fetches the PNG
 * from the private store and streams it to the client with
 * ETag-based caching.
 *
 * Public read, no auth required, but only for the charts the ML Insights
 * carousel lists (`ML_PLOT_GROUPS` in `src/data/ml-plot-groups.ts`). Any other
 * name is a 404 with no Blob read, whether or not a PNG sits under that name,
 * so an upload under a new name stays private until it is listed.
 *
 * Rate-limited per client address (a valid owner cookie exempt). The carousel
 * loads only the active plot and the browser caches it for an hour, so
 * flipping through every listed plot in a minute is one request each. The list
 * stays at or under 30 plots (see `ml-plot-groups.ts`) so that this limit
 * covers that, with room for revalidations.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { get } from '@vercel/blob';
import { isOwner, rejectIfRateLimited } from '../_lib/auth-helpers.js';
import logger from '../_lib/logger.js';
import { isPublicMLPlotName } from '../../src/data/ml-plot-groups.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'GET only' });
  }

  // The limiter sends the 429 itself, before any parsing or Blob read.
  if (
    !isOwner(req) &&
    (await rejectIfRateLimited(req, res, 'ml-plot-image', 30))
  ) {
    return;
  }

  const name = req.query.name;
  if (!name || typeof name !== 'string') {
    return res.status(400).json({ error: 'Missing ?name= parameter' });
  }

  // Sanitize: only allow alphanumeric, underscore, hyphen
  if (!/^[\w-]+$/.test(name)) {
    return res.status(400).json({ error: 'Invalid plot name' });
  }

  // Serve only the carousel's charts. The answer is the one a missing blob
  // gets, so a listed-but-absent chart and an unlisted one look alike.
  if (!isPublicMLPlotName(name)) {
    return res.status(404).json({ error: 'Plot not found' });
  }

  const blobPath = `ml-plots/latest/${name}.png`;

  try {
    const ifNoneMatch = req.headers['if-none-match'] ?? undefined;
    const result = await get(blobPath, {
      access: 'private',
      ifNoneMatch: typeof ifNoneMatch === 'string' ? ifNoneMatch : undefined,
    });

    if (!result) {
      return res.status(404).json({ error: 'Plot not found' });
    }

    if (result.statusCode === 304) {
      res.setHeader('ETag', result.blob.etag);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.status(304).end();
    }

    res.setHeader('Content-Type', result.blob.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('ETag', result.blob.etag);
    res.setHeader('Cache-Control', 'public, max-age=3600');

    // Pipe the stream to the response
    const reader = result.stream.getReader();
    const pump = async (): Promise<void> => {
      const { done, value } = await reader.read();
      if (done) {
        res.end();
        return;
      }
      res.write(value);
      return pump();
    };
    await pump();
  } catch (err) {
    logger.error({ err, blobPath }, 'Plot image proxy failed');
    return res.status(500).json({ error: 'Failed to fetch plot image' });
  }
}
