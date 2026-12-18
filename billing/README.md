# Optional paid service

Deploy this Worker alongside the gateway to sell prepaid access. The checkout lives at the billing Worker's root URL and the operator dashboard at `/admin`. Accounts belong to Telegram users. A person's private chat, group turns and guest turns all draw from the same balance.

## Enable billing

1. In `cloudflare.config.ts` (under `mode === "billing"`), point `STATE` at the gateway's existing R2 bucket. You can deploy without either deposit address or payment RPC. Chat starts closed. Customers can apply while it is closed.
2. In Cloudflare Zero Trust, create a self-hosted Access application for `<billing-host>/admin` with an Allow policy for your administrators. The path covers the dashboard and its descendants, including `/admin/api/*` and file downloads. Apply the admin policy on each billing hostname you use, including an enabled `workers.dev` hostname. The Worker checks Cloudflare’s authenticated Access context before serving any admin route. The customer checkout at `/` uses its own account sign-in. [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) · [Application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)

3. Deploy the billing Worker. To accept a chain, also set its corresponding RPC secret. The endpoint must support finalized transaction and block lookups. For local checkout testing, set the same secret in `.dev.vars.billing` at the repository root and restart `cf dev`.
   ```sh
   npx cf deploy --mode billing
   # Optional, for Ethereum mainnet
   npx cf workers secrets update ETH_RPC_URL --mode billing --type secret_text
   # Optional, for Solana mainnet
   npx cf workers secrets update SOL_RPC_URL --mode billing --type secret_text
   ```
4. Open `https://<billing-host>/admin#deposits` through Cloudflare Access. Enter a public receiving address for either or both networks and select **Save deposit addresses**. Choose a wallet you control that accepts native ETH with transaction data or native SOL with a memo. The merchant keeps the signing keys. Each field can also inherit an optional config variable in `cloudflare.config.ts`, `ETH_RECIPIENT` or `SOL_RECIPIENT`. Saving a dashboard address overrides that network immediately. Clearing a saved or inherited address and saving disables that network. **Use config default** followed by **Save deposit addresses** restores inheritance. Editing one network leaves the other network's source alone.
   In **Plan settings**, set the USD rates per million input and output tokens, the weekly base allowance, subscriber multiplier, optional free allowance, monthly subscription price and the number of Telegram Stars per dollar. Add your support contact and provider cost rates there too.
5. In `cloudflare.config.ts`, uncomment the `BILLING` `bindings.worker(...)` binding (with `exportName: "GatewayBilling"`). Set `BILLING_ENABLED: bindings.text("true")` and deploy the gateway with its usual command. With billing enabled, the dashboard controls Telegram admission. Deployments with billing disabled use the gateway's static `ALLOWED_TG_USERS` setting. Choose the upstream API with `LLM_API_FORMAT`. Metered Anthropic Messages deployments use `/v1/messages/count_tokens`. Responses and Chat Completions deployments use the usage reports from their own API.
6. Register the Telegram webhook with `pre_checkout_query` and `message` included. Set the shell variable `GATEWAY_URL` to the public gateway origin and use the same bot token and webhook secret as the main deployment.
   ```sh
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d url="$GATEWAY_URL/tg/webhook" -d secret_token="$TELEGRAM_WEBHOOK_SECRET" \
     -d 'allowed_updates=["message","callback_query","guest_message","stopped_message_generation","pre_checkout_query"]'
   ```
   The gateway can add missing payment updates to the registered URL when it matches the authenticated webhook or the public origin. If a reverse proxy rewrites the host or path, set the optional gateway variable `TELEGRAM_WEBHOOK_URL` to the exact URL registered with Telegram. For a self-signed certificate or an externally managed forwarding URL, keep the certificate and enable `pre_checkout_query` and `message` on that registration. A temporary failure to read Telegram’s management API still allows an invoice. Telegram collects Stars only after the bot confirms pre-checkout.

   Publish the **standalone checkout URL** on your service's website. Customers can see the USD price there before signing in. Inside Telegram, `/topup` buys tokens with Stars. Telegram requires Stars for digital purchases inside Telegram apps. [Telegram digital payments](https://core.telegram.org/bots/payments-stars)

## Opening chat and approving users

In **Admin → Plan settings → Service access**, choose who can join and how chat is billed. Select **Open the service** when ready and save. While the service is closed, chat and new purchases are paused. Whitelist applications still work. You can set prices, addresses and admission before opening.

| Who can join | Free chat | Wallet or subscription |
| --- | --- | --- |
| Everyone | Any Telegram account can chat for free. | Anyone can buy wallet tokens or subscribe. |
| Whitelist only | Approved accounts can chat for free. | Approval is required before funding or using the service. |

Free chat has no weekly billing limit and needs no receiving address. Paid mode requires a receiving address and mainnet RPC for at least one chain, or explicit Stars-only billing. By default each chat needs wallet tokens or remaining subscription quota. To offer a free tier, enable **Give non-subscribers the base allowance every week in paid mode**. Suspended accounts are blocked in all four combinations.

Removing the last configured payment method while paid access is open closes chat. Restoring an address alone leaves it closed until an admin opens it again. Closing chat or selecting free access stops automatic renewal on existing memberships. Customers keep the rest of their paid term and wallet balance. They can subscribe again after the term ends if paid access resumes. Calls already in progress settle under their original terms. Free calls still record usage and provider cost. Suspensions and the gateway's optional daily budget continue to apply.

### Apply and review

- A user sends `/apply` or `/apply Please add me to the workspace` in a **private** chat with the bot. Alternatively, they send `/account`, sign in to the checkout and select **Apply for access**. Telegram supplies the applicant's identity. The optional note helps the admin recognize the request.
- In **Admin → Users → Access applications**, the administrator sees the applicant's Telegram name and username when available, note and application time. Choose **Approve** or **Decline** on that row. Filter the user list to **Whitelist** to see approved accounts. For direct grants, use **Add a user → Add to whitelist** or open an existing account and choose **Add to whitelist**. In whitelist mode, removing approval blocks the next request and stops renewal. In open mode, suspending the account blocks it. Switching back to whitelist mode enforces the saved list and stops renewals for ineligible accounts.
- `POST /api/apply` accepts a JSON object with an optional `note` of up to 500 characters, such as `{"note":"I’m on the design team"}`. It uses the secure checkout session issued after `/account` sign-in. The response contains `status` and a confirmation message. Repeated submissions return the existing decision. Customers can check `approval_status` in `GET /api/account` or send `/account` to the bot. In whitelist mode a declined or revoked account needs a new administrator decision. In open admission the API returns `open` and leaves the whitelist and application queue untouched.

Keep the RPC for a retired chain available while outstanding payments settle. Removing or changing a receiving address stops the checkout from inviting new transfers to it. The ledger can still verify transfers to the original invoice address within its deadline, and can record Stars payments already approved. A temporary RPC or price-feed outage prevents the affected quote from being issued. It leaves the saved charging policy in effect.

## Pricing and subscriptions

| Default | Amount |
| --- | --- |
| Input | $1.00 per million tokens |
| Output | $2.00 per million tokens |
| Weekly base | 100,000 tokens. Giving this allowance to non-subscribers is optional and starts off. |
| Monthly subscription | $2.00, paid with 2,000,000 wallet tokens |
| Subscriber allowance | 2,000,000 tokens per week (20× base). Four full weekly allowances cost $8.00 at wallet rates. |

A customer enters a dollar amount and receives whole tokens at the input price. At the default rates, $1 buys enough for 1,000,000 input tokens or 500,000 output tokens. A call with 100,000 input and 10,000 output uses 120,000 tokens. Both the plan and a top-up of the same dollar amount use the same whole-token conversion. Model calls use the prices in effect when they start. Input includes fresh, cache-write and cache-read tokens. The ledger rounds the output portion up once per call.

For OpenAI-compatible APIs the Worker temporarily reserves a conservative input estimate and capped output before forwarding a request. It settles the wallet from the provider’s reported token counts. Streamed Chat Completions must support `stream_options.include_usage`. For Anthropic Messages, paid mode uses the provider’s input-count endpoint.

Each account's allowance refills every seven days from enrollment. Chat spends the weekly allowance first and then the purchased wallet balance. Wallet tokens persist. A subscription sets the current week's limit to the base allowance times the configured multiplier and carries forward usage already spent. The only refill window is seven days. Adjusting the base or multiplier updates current weekly limits. Disabling the free tier preserves subscriber allowances. Setting the base to zero pauses subscription sales and renewals while wallet spending continues.

The checkout and the bot's private `/subscribe` command show the monthly token charge before confirmation. Only the wallet pays for subscriptions. A subscription renews at the confirmed token price each calendar month. A January 31 subscription renews on February's last day, then on March 31. Cancel in the checkout or with `/unsubscribe` to keep the current paid term and stop its next renewal. If the wallet cannot fund renewal, chat can use remaining wallet tokens and any enabled free allowance. [Cloudflare Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)

On upgrade, existing deployments keep their open or closed state and start with whitelist admission. The previous stock offer ($1 per month, 100,000 base tokens, $1/$2 input/output rates) switches to the new defaults. Custom pricing and its existing 5× multiplier are preserved. Each active subscription keeps its confirmed renewal price. The free weekly tier is opt-in after upgrading.

## Buying tokens

1. Once paid access is open and you meet the admission policy, send `/account` in a private chat with the bot. Tap **Copy login code** in Telegram. Open the merchant’s standalone checkout in your browser and paste the code within ten minutes.
2. Under **Buy tokens**, enter a USD amount, choose **ETH** or **SOL**, then select **Get payment quote**. The invoice gives you the wallet tokens, exact coin amount, mainnet, recipient, reference and UTC deadline. The checkout checks the merchant's mainnet RPC before issuing the quote.
3. Approve one transfer on the selected mainnet. Leave enough in your wallet to cover its network fee separately.
   - For **ETH**, choose **Pay with Ethereum wallet**. A compatible browser wallet fills in the recipient, exact native ETH and hex transaction data. Approving submits the hash for verification. To pay manually, copy all three fields into an Ethereum mainnet wallet that supports transaction data, then paste the hash into **Verify payment**. [Ethereum JSON-RPC](https://ethereum.org/developers/docs/apis/json-rpc/)
   - For **SOL**, choose **Open Solana wallet**. A Solana Pay wallet fills in the recipient, exact native SOL and invoice memo. A manual transfer needs the same three fields on Solana mainnet. After approving, copy the signature from wallet activity into **Verify payment**. [Solana Pay transfer requests](https://github.com/solana-developers/solana-pay/blob/master/SPEC1.1.md)
4. The transfer must be **included in a block by the 15-minute deadline**. You can submit the hash or signature later. When the invoice shows **Paid**, the purchased tokens are available to chat or buy the monthly plan.

### How the dollar quote works

The checkout uses the last ETH–USD or SOL–USD trade from Coinbase Exchange and accepts a price at most five minutes old. It divides your USD amount by that price, rounding up only to the smallest transferable unit (one wei or one lamport). Both the coin amount and the wallet token amount are fixed on the invoice. The network fee is additional and goes through your wallet. [Coinbase Exchange product ticker](https://docs.cdp.coinbase.com/api-reference/exchange-api/rest-api/products/get-product-ticker)

For example, a **$10** invoice at **$2,500 per ETH** would ask for **0.004 ETH**. At **$200 per SOL**, the same purchase would ask for **0.05 SOL**. Either buys **10 million wallet tokens** at the default $1 per million input tokens. These examples use illustrative exchange rates.

### How long settlement takes

| Network | What the merchant verifies | Typical wait after the transaction lands |
| --- | --- | --- |
| Ethereum mainnet | A successful transfer for the exact amount, destination and invoice data in a canonical block at or below the finalized head | About 15 minutes under normal conditions. [Ethereum finality](https://ethereum.org/roadmap/single-slot-finality/) |
| Solana mainnet | A successful finalized transaction with the invoice memo, a signed native transfer and the corresponding increase in the recipient's balance | Roughly 13–20 seconds after confirmation, based on about 32 slots at 400–600 ms. [Solana confirmation guide](https://solana.com/developers/cookbook/transactions/confirmation) |

Wallet approval, block inclusion, finality and the next service check each take time. Finality can come after the quote expires. After you submit a hash or signature, **Confirming** means the service is checking it in the background for up to 24 hours, even if you close the page. Open the original invoice under **Invoices** to see its status. If a check times out, resubmit the **same transaction ID**. If the transfer landed late or used a different amount or reference, contact the merchant via `/paysupport` with the invoice ID and transaction ID before making another payment.

For Telegram Stars, send `/topup 5` in your private chat to buy $5 of tokens. The default is 50 Stars per dollar, rounded up to a whole Star per invoice. The bot delivers the tokens after Telegram confirms payment. Replayed receipts and refunds apply once. A refund takes back the purchased tokens. If the wallet falls below zero, topping up to cover the debt restores spending. Use `/paysupport` for the merchant's contact. [Telegram payment API](https://core.telegram.org/bots/api#refundstarpayment)

The gateway reserves input and output capacity before each billed call, limits output to the available balance, and settles from reported usage. A failed call returns its hold. An unreported call releases its hold after two hours on the next account check. A late report settles once. Operators can configure provider costs independently from selling prices.

To disconnect the billing integration entirely, disable `BILLING_ENABLED` on the gateway after approved Stars purchases finish. Keep the standalone checkout available for outstanding crypto invoices.

On upgrade, existing wallet balances, passes, outstanding invoices and usage reservations convert once at the deployment's last configured tokens-per-credit rate. Older prepaid passes keep their original allowances and end dates. Recurring wallet charges require a new monthly subscription confirmation.

## Operator dashboard

- **Model provider** at `/admin#provider` configures the protocol, authentication header, primary and optional secondary model IDs, HTTPS base URL and write-only API key. Choose an OpenAI, Anthropic, xAI or DeepSeek preset, or enter your gateway’s settings with **Custom compatible provider**. Model settings and credentials can each come from the deployment config or the dashboard. A blank key keeps the saved credential for the same origin. Changing host or port requires a key. **Use deployment settings** clears all dashboard overrides. If the gateway has no complete credential pair, model calls return HTTP 503 before a wallet charge.
- The chat agent reads the model selection before each user turn and continues the existing transcript when the selection changes. Each upstream request uses one snapshot of the settings for token counting and generation. If you change protocols during a multi-call turn, a subsequent call using the old protocol can be refused. The next user message picks up the new selection. When upgrading separate Workers, deploy billing first, then deploy the gateway with its updated agent image. For a runner you start by hand against a billing-enabled gateway, set `AGENT_MODEL_FROM_GATEWAY=true` in the runner’s environment.
- **Overview** shows USD top-up sales, actual native amounts received, active subscriptions, model tokens and estimated cost. Refunds are excluded. Spending tokens already in a wallet adds no new sale.
- **Users** supports Telegram ID search and pre-enrollment. A user page shows the wallet, weekly usage and next refill, subscription and payment history, and account adjustments. Admins can airdrop tokens, grant a fixed term of the configured plan, revoke a subscription or suspend an account.
- **Chat history and files** opens automatically under **Users → select a Telegram ID**. The latest captured turn opens with its prompt, final reply and generated files. Use **Preview** on text files or **Download** for the original. History includes attributed group and guest turns completed while the gateway billing integration was enabled. Each text field retains up to 64,000 characters. The text viewer reads the first 32 KiB and downloads stream through authenticated admin routes. **Private chat storage** gives access to private output files and checkpoint archives already in the gateway bucket by Telegram ID, including older checkpoints. An archive contains the original transcript and workspace. If an older private account has never enrolled in billing, use **Users → Add a user** with its Telegram ID to browse its existing storage.
- **Cleanup** takes a user ID and UTC cutoff. It removes captured turns older than that cutoff and the R2 output files belonging to them, in resumable batches. The gateway manages its recovery checkpoints under its existing retention policy. Accounts, payment identifiers, grants and usage totals survive cleanup.

The ledger uses one SQLite-backed Durable Object per billing deployment. Only the gateway's named service binding can submit usage or issue sign-in codes. The public endpoints authenticate browser sessions or the administrator. Use a separate billing deployment and receiving addresses for each independent merchant.

## Test locally

Run `npx cf dev --mode billing -- --ip 127.0.0.1 --port 8787` (or `npm run dev:billing -- -- --ip 127.0.0.1 --port 8787`) and open `http://127.0.0.1:8787/admin`. The `access.dev` setting in `cloudflare.config.ts` simulates an authenticated operator for local development. Production uses the Access policy configured in Zero Trust. [Local Access simulation](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#test-ctxaccess-locally)

With Node 22.23 or newer and the repository's npm dependencies installed, run `npm run test:billing`. The tests use in-memory SQLite, an isolated Workers runtime and simulated payment-network responses. After building the gateway with `sh crates/gateway/build-release.sh`, run `node --test billing/test/gateway.mjs` to exercise Telegram purchases and model admission through the compiled gateway in both deployment modes. For a local gateway plus billing Worker, run `npx cf dev` for the gateway and `npx cf dev --mode billing` in a second terminal with development secrets, the existing external runner and a mock Bot API as described in the main README.
