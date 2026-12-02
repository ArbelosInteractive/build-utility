import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomUUID } from 'node:crypto';

export class PromotionError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const deny = (status, message) => { throw new PromotionError(status, message); };
export class Promotions {
  constructor(path, secret, clock = () => Date.now()) {
    if (!secret || secret.length < 32) throw new Error('PROMOTION_HASH_KEY must have at least 32 characters. Keep it stable.');
    this.secret = secret; this.clock = clock;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS campaigns(id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codes(campaign TEXT NOT NULL, platform TEXT NOT NULL, code TEXT NOT NULL, claim TEXT,
        PRIMARY KEY(platform,code));
      CREATE TABLE IF NOT EXISTS claims(id TEXT PRIMARY KEY, campaign TEXT NOT NULL, account TEXT NOT NULL,
        platform TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(campaign,account));
      CREATE TABLE IF NOT EXISTS attempts(account TEXT PRIMARY KEY, starts INTEGER NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS redemptions(claim TEXT PRIMARY KEY, platform TEXT NOT NULL,
        transaction_hash TEXT NOT NULL, product TEXT NOT NULL, completed INTEGER NOT NULL,
        UNIQUE(platform,transaction_hash));`);
  }
  close() { this.db.close(); }
  hash(code) { return createHmac('sha256', this.secret).update(String(code).trim().toUpperCase()).digest('hex'); }
  configure(config) {
    const c = structuredClone(config);
    if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(c.id ?? '') || !/^[a-z0-9-]{3,64}$/i.test(c.code ?? '')) throw new Error('Invalid campaign identity/code');
    if (!['gift','discount'].includes(c.kind) || typeof c.enabled !== 'boolean') throw new Error('Invalid campaign kind/status');
    if (!Number.isSafeInteger(c.maximumClaims) || c.maximumClaims < 1) throw new Error('Invalid claim limit');
    if (!Number.isFinite(Date.parse(c.startsUtc)) || !Number.isFinite(Date.parse(c.endsUtc)) || Date.parse(c.endsUtc) <= Date.parse(c.startsUtc)) throw new Error('Invalid time window');
    if (!Array.isArray(c.rewardProductIds) || !c.rewardProductIds.length || c.rewardProductIds.some(x => typeof x !== 'string' || !x.trim())) throw new Error('Missing rewards');
    if (!c.title || !c.terms || !/^\d+$/.test(c.apple?.appId ?? '') || !c.apple?.productId || !c.google?.productId) throw new Error('Missing platform configuration/terms');
    if (c.kind === 'discount' && (!Number.isInteger(c.percentOff) || c.percentOff < 1 || c.percentOff > 99 || !c.google.regularProductId || c.google.regularProductId === c.google.productId)) throw new Error('Invalid discounted product mapping');
    const hash = this.hash(c.code); delete c.code;
    const old = this.db.prepare('SELECT config FROM campaigns WHERE id=?').get(c.id);
    if (old && this.db.prepare('SELECT 1 FROM claims WHERE campaign=? LIMIT 1').get(c.id)) {
      const prior = JSON.parse(old.config);
      for (const key of ['kind','rewardProductIds','apple','google','percentOff'])
        if (JSON.stringify(prior[key]) !== JSON.stringify(c[key])) throw new Error('Claimed campaign rewards cannot change; create a new campaign');
    }
    this.db.prepare('INSERT INTO campaigns VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET code_hash=excluded.code_hash, config=excluded.config').run(c.id, hash, JSON.stringify(c));
  }
  setEnabled(id, enabled) {
    const row = this.db.prepare('SELECT config FROM campaigns WHERE id=?').get(id);
    if (!row) throw new Error('Unknown campaign');
    const c = JSON.parse(row.config); c.enabled = enabled;
    this.db.prepare('UPDATE campaigns SET config=? WHERE id=?').run(JSON.stringify(c), id);
  }
  importCodes(id, platform, codes) {
    if (!['apple','google'].includes(platform) || !this.db.prepare('SELECT 1 FROM campaigns WHERE id=?').get(id)) throw new Error('Unknown campaign/platform');
    const normalized = codes.map(c => c.trim().toUpperCase()).filter(Boolean);
    if (normalized.some(c => !/^[A-Za-z0-9-]{3,128}$/.test(c))) throw new Error('Import one raw platform code per line, without CSV headers');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let count = 0;
      for (const code of normalized) count += Number(this.db.prepare('INSERT OR IGNORE INTO codes(campaign,platform,code) VALUES(?,?,?)').run(id,platform,code).changes);
      this.db.exec('COMMIT'); return count;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  rateLimit(account) {
    const now = this.clock();
    this.db.prepare(`INSERT INTO attempts VALUES(?,?,1) ON CONFLICT(account) DO UPDATE SET
      count=CASE WHEN starts < ? THEN 1 ELSE count+1 END,
      starts=CASE WHEN starts < ? THEN excluded.starts ELSE starts END`).run(account,now,now-60000,now-60000);
    if (this.db.prepare('SELECT count FROM attempts WHERE account=?').get(account).count > 20) deny(429,'Too many attempts. Try again in a minute.');
  }
  resolve(account, code, platform, reserve = false) {
    if (!account) deny(401,'Sign in to claim a promotion.');
    if (!['apple','google'].includes(platform)) deny(400,'Use an Apple or Google mobile build.');
    this.rateLimit(account);
    const row = this.db.prepare('SELECT config FROM campaigns WHERE code_hash=?').get(this.hash(code));
    if (!row) deny(404,'Code not found. Check the spelling.');
    const c = JSON.parse(row.config), now = this.clock();
    if (!c.enabled) deny(410,'This promotion is unavailable.');
    if (now < Date.parse(c.startsUtc)) deny(409,'This promotion has not started yet.');
    if (now >= Date.parse(c.endsUtc)) deny(410,'This promotion has ended.');
    const result = {
      campaignId:c.id, title:c.title, kind:c.kind, percentOff:c.percentOff,
      endsUtc:c.endsUtc, rewardProductIds:c.rewardProductIds, terms:c.terms,
      productId:c[platform].productId, regularProductId:c[platform].regularProductId ?? '',
      action:platform === 'google' && c.kind === 'discount' ? 'purchase' : 'redeem',
      redemptionUrl:'', claimId:''
    };
    if (!reserve) return result;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let claim = this.db.prepare('SELECT * FROM claims WHERE campaign=? AND account=?').get(c.id,account);
      if (claim && claim.platform !== platform) deny(409,'This reward was already reserved on your other platform. Finish redemption there.');
      if (!claim) {
        const count = this.db.prepare('SELECT COUNT(*) AS n FROM claims WHERE campaign=?').get(c.id).n;
        if (count >= c.maximumClaims) deny(410,'All rewards for this promotion have been claimed.');
        claim = {id:randomUUID()};
        if (result.action === 'redeem') {
          const available = this.db.prepare('SELECT code FROM codes WHERE campaign=? AND platform=? AND claim IS NULL LIMIT 1').get(c.id,platform);
          if (!available) deny(410,'No codes remain for this platform.');
          this.db.prepare('UPDATE codes SET claim=? WHERE platform=? AND code=? AND claim IS NULL').run(claim.id,platform,available.code);
        }
        this.db.prepare('INSERT INTO claims VALUES(?,?,?,?,?)').run(claim.id,c.id,account,platform,now);
      }
      result.claimId = claim.id;
      if (result.action === 'redeem') {
        const issued = this.db.prepare('SELECT code FROM codes WHERE claim=?').get(claim.id);
        if (!issued) throw new Error('Missing reservation');
        result.redemptionUrl = platform === 'apple'
          ? `https://apps.apple.com/redeem?ctx=offercodes&id=${encodeURIComponent(c.apple.appId)}&code=${encodeURIComponent(issued.code)}`
          : `https://play.google.com/redeem?code=${encodeURIComponent(issued.code)}`;
      }
      this.db.exec('COMMIT'); return result;
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  report() {
    return this.db.prepare(`SELECT c.id, c.config,
      (SELECT COUNT(*) FROM claims WHERE campaign=c.id) AS reservations,
      (SELECT COUNT(*) FROM redemptions r JOIN claims cl ON cl.id=r.claim WHERE cl.campaign=c.id) AS completed,
      (SELECT COUNT(*) FROM codes WHERE campaign=c.id AND platform='apple' AND claim IS NULL) AS appleRemaining,
      (SELECT COUNT(*) FROM codes WHERE campaign=c.id AND platform='google' AND claim IS NULL) AS googleRemaining
      FROM campaigns c`).all().map(({config,...row}) => ({...row,enabled:JSON.parse(config).enabled}));
  }

  status(account, campaignId) {
    if (!account) deny(401,'Sign in to check a promotion.');
    const row = this.db.prepare(`SELECT c.id AS claimId,c.campaign AS campaignId,c.platform,
      c.created AS reservedAt,r.completed AS completedAt FROM claims c
      LEFT JOIN redemptions r ON r.claim=c.id WHERE c.account=? AND c.campaign=?`).get(account,campaignId);
    return row ? {...row,state:row.completedAt == null ? 'reserved' : 'redeemed'}
      : {campaignId,state:'unclaimed'};
  }

  // TRUSTED BACKEND ONLY: call after receipt validation AND durable entitlement grant.
  // Never pass client assertions here or expose this method as a public HTTP route.
  recordVerifiedRedemption({account,claimId,platform,productId,transactionId}) {
    if ([account,claimId,platform,productId,transactionId].some(x => typeof x !== 'string' || !x.trim()))
      deny(400,'Missing verified transaction identity.');
    const transactionHash=createHmac('sha256',this.secret).update('transaction:'+transactionId).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claim=this.db.prepare('SELECT * FROM claims WHERE id=? AND account=?').get(claimId,account);
      if (!claim) deny(404,'Reservation not found.');
      const c=JSON.parse(this.db.prepare('SELECT config FROM campaigns WHERE id=?').get(claim.campaign).config);
      if (claim.platform !== platform || c[platform]?.productId !== productId) deny(409,'Transaction does not match reservation.');
      const existing=this.db.prepare('SELECT * FROM redemptions WHERE claim=? OR (platform=? AND transaction_hash=?)').all(claimId,platform,transactionHash);
      if (existing.length && (existing.length !== 1 || existing[0].claim !== claimId || existing[0].transaction_hash !== transactionHash))
        deny(409,'Transaction or reservation already completed.');
      if (!existing.length) this.db.prepare('INSERT INTO redemptions VALUES(?,?,?,?,?)').run(claimId,platform,transactionHash,productId,this.clock());
      this.db.exec('COMMIT');
      return this.status(account,claim.campaign);
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
}
