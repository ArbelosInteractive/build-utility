import { Promotions, PromotionError } from './promotions.mjs';
import { createPromotionServer } from './http.mjs';
const title = process.env.PLAYFAB_TITLE_ID, secret = process.env.PLAYFAB_SECRET_KEY;
if (!/^[a-z0-9]+$/i.test(title ?? '') || !secret) throw new Error('Configure server PlayFab credentials');
const promotions = new Promotions(process.env.PROMOTION_DB || 'promotions.sqlite', process.env.PROMOTION_HASH_KEY);
createPromotionServer(promotions, async ticket => {
    const auth = await fetch(`https://${title}.playfabapi.com/Server/AuthenticateSessionTicket`, {
      method:'POST', headers:{'Content-Type':'application/json','X-SecretKey':secret},
      body:JSON.stringify({SessionTicket:ticket}),signal:AbortSignal.timeout(15000)
    });
    const payload = await auth.json(), account = payload.data?.UserInfo?.PlayFabId;
    if (!auth.ok || !account || payload.data?.IsSessionTicketExpired) throw new PromotionError(401,'Sign in again to use this code.');
    return account;
}).listen(Number(process.env.PORT || 8090),process.env.HOST || '127.0.0.1');
