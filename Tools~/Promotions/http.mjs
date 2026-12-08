import http from 'node:http';
import { PromotionError } from './promotions.mjs';

export function createPromotionServer(promotions, authenticate) {
  const server = http.createServer(async(req,res) => {
    res.setHeader('Content-Type','application/json'); res.setHeader('Cache-Control','no-store');
    if (req.method !== 'POST' || !['/promotions/preview','/promotions/claim','/promotions/status'].includes(req.url)) { res.writeHead(404).end('{}'); return; }
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 8192) throw new PromotionError(413,'Request too large.'); }
      let input; try { input=JSON.parse(body); } catch { throw new PromotionError(400,'Invalid request.'); }
      const isStatus=req.url === '/promotions/status';
      if (!input || typeof input.ticket !== 'string' || !input.ticket ||
        (isStatus ? !/^[a-z0-9][a-z0-9-]{2,63}$/.test(input.campaignId ?? '') : typeof input.code !== 'string' || input.code.length > 64))
        throw new PromotionError(400,'Sign in and enter a valid code or campaign.');
      const account = await authenticate(input.ticket);
      if (!account) throw new PromotionError(401,'Sign in again to use this code.');
      const result = isStatus ? promotions.status(account,input.campaignId)
        : promotions.resolve(account,input.code,input.platform,req.url.endsWith('/claim'));
      res.writeHead(200).end(JSON.stringify(result));
    } catch(e) {
      // Never log tickets, campaign codes or issued platform codes.
      res.writeHead(e instanceof PromotionError ? e.status : 503).end(JSON.stringify({error:e instanceof PromotionError ? e.message : 'Promotions are temporarily unavailable. Try again.'}));
    }
  });
  server.requestTimeout = 30000; server.headersTimeout = 10000;
  return server;
}
