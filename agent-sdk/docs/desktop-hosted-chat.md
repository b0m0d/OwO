# Desktop hosted chat and OwO credits

In the signed-in Windows workbench, choose **对话** (not **Work**) and a model
marked **OwO 积分**. The account gateway verifies an active Pro trial and computes
the charge. Each completed reply displays the settled charge and input/output/cache
counts. The same receipt is stored with the reply and shown when reopening the
session. Settings → 用量与计费 reads the same central ledger as the web account.
Providers configured with the user's own key continue to report local token usage
and never use the hosted billing route, even when the upstream model name overlaps.

The current hosted endpoint supports text only and up to 512 output tokens. The
client sends the newest prompt plus whole recent exchanges (up to 8 messages and
4096 encoded bytes); older history stays local. The latest prompt is not silently
truncated. Work mode, tools, images, and desktop Agent dispatch are not hosted by
this endpoint. If no receipt is returned after an interruption, consult the
account ledger before retrying. The account credentials are never put in the
renderer, core environment, or installer. Electron issues an expiring model/turn
grant and forwards a single request via loopback to the authenticated HTTPS
gateway. The gateway retains route-level rate limits and settlement idempotency.

Release gate: from an isolated desktop profile, verify two accounts, all three
hosted models, a custom model, a revoked grant, and history reload. Record actual
gateway receipts and pre/post account ledger balances, then verify the installed
package and the update manifest. Tests that substitute an upstream response are
not evidence of real upstream metering.
