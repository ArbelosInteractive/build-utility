# DLC Pump promotions

Supports gift campaigns and percentage-off campaigns, using platform purchases for delivery. A campaign reservation is **not a completed redemption** and never grants inventory.

## Authoring

Open **Build Utility > DLC Pump > Promotions**. Create an asset in an Editor folder outside Resources. Configure the campaign ID/code, UTC opening/closing times, claim cap, reward product IDs and platform products. Campaigns default to disabled. Validation blocks incomplete exports. Export server JSON outside Assets; campaign secrets and platform code pools must never ship in a player build.

Apple: configure an approved free or paid offer on the selected product in App Store Connect. Import unique platform codes. Both gift and discount campaigns use Apple's redemption URL. Configure the paid price in each storefront; the campaign's percentage is not an instruction to Apple to change its price.

Google gifts: import unique Google promo codes for the selected product. Google's non-subscription code quota is currently 500 per app per quarter. This service cannot generate additional valid platform codes.

Google discounts: this integration uses a distinct discounted non-consumable product with the same reward mapping. The legacy Unity IAP adapter in TSW does not expose one-time offer-token selection. Configure and publish the discounted product in Google and PlayFab, and publish its content manifest. This is a paid product and does not consume the free-code pool. It is not a secret Google eligibility rule: a custom campaign code controls the app's presentation, not marketplace access. Prefer native discount offers when the game migrates to an IAP adapter supporting them. Do not advertise strict code-exclusive access or a hard global purchase cap using this fallback.

Discount checkout must compare actual marketplace prices in the same currency. If the available reduction is smaller than advertised, stop checkout. Do not fabricate localized prices from a percentage.

## Server

Node 24 or newer; built-in SQLite (currently experimental in Node 24), no npm dependencies. Use a persistent local volume on one service instance. SQLite handles simultaneous requests/connections atomically, but do not put its database on a network filesystem or run independent replicas with separate copies. Use a managed transactional database adapter before scaling horizontally.

Set environment variables through your host's secret/configuration manager:

- `PLAYFAB_TITLE_ID`, `PLAYFAB_SECRET_KEY`: authenticate the caller's session ticket. Never accept a caller-supplied account ID.
- `PROMOTION_HASH_KEY`: stable random secret of at least 32 characters. Used to hash public campaign codes for lookup. Back it up securely; changing it invalidates existing lookups.
- `PROMOTION_DB`: absolute path on a persistent private volume. Contains unused platform codes and account reservations; restrict access and encrypt backups.
- `HOST`/`PORT`: default `127.0.0.1:8090`. Put the service behind HTTPS, request-size/time limits and ingress abuse protection. The service has per-account rate limiting, not an internet-edge firewall.

From `Tools~/Promotions`:

```text
node cli.mjs import campaign.json
node cli.mjs codes live-event apple apple-codes.txt
node cli.mjs codes live-event google google-codes.txt
node cli.mjs enable live-event
node cli.mjs report
node server.mjs
node cli.mjs disable live-event
node --test promotions.test.mjs
```

Code files contain one raw platform code per line, without CSV headers. Import the correct pool for each product/offer. Duplicate codes are never allocated twice. The report contains reservation counts and remaining code counts, **not completed purchase totals**. Reconcile completion against platform/entitlement transaction reports; this service has no verified receipt ingestion endpoint.

Requests: authenticated `POST /promotions/preview` and `/promotions/claim`, JSON `{ticket, code, platform}` where platform is `apple` or `google`. No public admin HTTP routes. Preview allocates nothing. Claim atomically reserves a platform code or discount route, at most once per game account/campaign. Retries return the same reservation. Changing devices/platform after reservation does not allocate a second gift. Never release a reservation just because its response was lost: the issued code may already have been redeemed externally.

Opening is inclusive and closing exclusive, using server UTC. The campaign deadline stops new issuance/access to the route. Already-issued codes follow platform expiry/deactivation rules; honor valid marketplace transactions even if they arrive after the campaign ends. Configure platform expiry alongside the campaign. Disabling a campaign does not invalidate already-issued platform codes.

## Game integration and live-event links

The game must configure an HTTPS endpoint, present a preview before reserving, check existing ownership, then open the approved platform redemption URL or purchase the configured discounted SKU. Grant through the existing verified purchase backend, not this API response. Interrupted downloads must not erase ownership.

For QR campaigns, encode `https://YOUR-ASSOCIATED-HOST/promotion?code=YOURCODE`. Configure the website's universal/app-link association files and the game's iOS associated domains / Android verified intent filters. Without that platform setup this is only a web link. The TSW handler queues an accepted code for Store > Redeem Code; it accepts only the configured host and path.

The claim window and content lifetime are different. Permanent wrestlers/stories stay owned. A temporary event needs an existing event entitlement with its own server-enforced schedule; this promotion tool does not create stories or implement temporary-access revocation.

## Release gates

1. Backend owner verifies server-side platform receipt validation, idempotent granting, account binding, restore and refund handling. TSW's `grantPurchasePayouts` server implementation is external; this package cannot certify it.
2. Publish platform/PlayFab products and matching manifests. Configure free/paid Apple offers and Google code pools/prices; check region-specific actual discounts.
3. Deploy the service with persistent storage and set the game endpoint. Configure link associations if using QR-to-app routing.
4. Test on Apple sandbox and Google license-test devices: valid/expired/unknown codes, owned content, cross-account/device, cancel, pending purchase, app killed during checkout, server timeout, duplicate response, restore after reinstall, interrupted download and refund.
5. Verify claimed stories/events actually exist and their map notifications use the game's existing toast system.

Local tests do not replace store approval, mobile sandbox purchases or deployment. No backend is deployed by importing this package.

## Server redemption tracking (prepared December 2, 2026)

The SQLite migration preserves existing reservations and adds a redemptions ledger.
An authenticated POST /promotions/status with {ticket,campaignId} returns unclaimed,
reserved or redeemed for the account derived from the verified PlayFab ticket. Client
account fields are ignored. Status works after campaign expiry and on either platform;
it does not return marketplace codes, transaction identifiers or another account's data.

Backend integration contract:
1. Validate the marketplace transaction and bind it to the authenticated PlayFab account.
2. Look up the reservation and verify the campaign's platform/product mapping.
3. Durably grant the configured entitlements with an idempotency key based on the verified
   marketplace transaction. Persist a retry/outbox job before acknowledging the purchase.
4. From trusted server code, call Promotions.recordVerifiedRedemption with
   {account,claimId,platform,productId,transactionId}. Never accept these as verified merely
   because a client supplied them. Use the original stable purchase transaction identity.
5. Retry the same completion after crashes. A duplicate succeeds without another record;
   replay against another account/claim or a mismatched product/platform fails.

This method records confirmed delivery; it does NOT validate receipts or grant items.
There is deliberately no public completion/reset endpoint. Backend receipt validation,
account binding and grant integration still need wiring by the backend owner. A platform
code can be shared externally: code issuance alone does not prove who redeemed it.
Reports now distinguish reservations from completed deliveries. Completion is accepted
past campaign expiry for a valid prior reservation. Refund/revocation handling remains
with the entitlement backend; this ledger records historical delivery, not current ownership.

Deploy one service against persistent local SQLite storage, retain the stable hash key,
and back up the database with SQLite's online backup mechanism. Do not run replicas with
separate databases or put the WAL database on a network filesystem. Use a shared transactional
SQL implementation before scaling to multiple hosts. Client test resets must never erase
these records. Changes are prepared in the shared package source, not deployed or published.
