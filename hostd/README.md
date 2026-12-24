# Troublemaker Host

Troublemaker Host is a single-machine control plane for company inboxes,
customer collaboration channels, and isolated Troublemaker runtimes. It keeps
provider credentials outside agent containers, journals delivery in SQLite,
and binds native conversations to durable OCI contexts.

When `gmail` is configured, hostd uses `gog` for native Gmail reads, drafts,
and delivery. Normal mail remains in Gmail; no forwarding mailbox or
reconstructed email transport is involved. A phone-and-Zulip business may omit
`gmail` entirely; those runtimes receive no email adapter or Gmail tools.

## Attributed phone Contact events

The optional `metaContact` exporter is disabled unless it has an exact Dataset,
host-owned access token, and an explicitly enabled exact source/campaign/prefill
binding. It does not treat a business line, a UTM parameter or referrer that is
not present in the SMS, or ordinary inbound text as attribution.

The current narrow bridge is a natural exact-prefill heuristic. Only the exact
draft Meta landing tuple
`https://tinyfat.com/?utm_source=meta&utm_medium=paid_social&utm_campaign=text_a_bot_sales_aug_2026&utm_content=static_v1`
(with Meta's optional single `fbclid`) changes the existing Text link to prefill
`Get me a TinyFat website!`. Hostd normalizes only Unicode composition and outer
whitespace, then requires an exact case-, spacing-, and punctuation-sensitive
match plus the enabled `meta` / campaign-ID binding. It atomically binds a
provider-message-derived claim to the relationship's first direct inbound event.
Missing, edited, duplicate, replayed, non-Meta, and non-allowlisted inputs fail
closed. An unmarked first contact also prevents a later exact-prefill message
from backfilling that relationship as campaign-acquired.

The protected Hostd configuration shape is:

```json
{
  "metaContact": {
    "datasetId": "<existing-dataset-id>",
    "accessTokenEnv": "META_CAPI_ACCESS_TOKEN",
    "attribution": {
      "enabled": true,
      "source": "meta",
      "campaignId": "111111111111111111",
      "exactPrefill": "Get me a TinyFat website!"
    },
    "testEventCodeEnv": "META_CAPI_TEST_EVENT_CODE"
  }
}
```

The same activation-only fragment is kept in
`hostd/meta-contact.config.example.json`; it is not loaded by default.

`testEventCodeEnv` is optional and should exist only during an intentional Meta
Test Events acceptance. The access token remains host-owned and never belongs
in the JSON file, browser, relay payload, or OCI runtime. This heuristic needs
no attribution-signing key or generated marker. `exactPrefill` is configurable;
when omitted in this protected build it defaults to `Get me a TinyFat website!`.
The durable outbox kind is partitioned by a one-way digest of the Graph endpoint,
API version, Dataset, and Test Events mode. Pending test rows therefore cannot
be sent as live events after configuration changes. Confirm the test partition
is fully delivered before removing its temporary test-event-code binding.

Only the provider-derived claim fingerprint, normalized source, campaign
identifier, observation time, and minimized conversion outbox are retained for attribution. The Meta
request contains standard `Contact`, a stable provider-message-derived
`event_id`, `action_source: "chat"`, event time, and SHA-256-normalized phone.
It omits SMS and form content, IP address, user agent, click identifiers,
referrer, and unrelated customer data. The normal relationship event retains the
original customer message for its authorized Operator path; the attribution
table, Meta outbox, Meta request, delivery error, and receipt do not copy it.

For the exact first attributed message, Hostd also gives only that relationship
Operator a protected intent hint. The hint treats the prefill as an inquiry, not
authority to build, deploy, publish, charge, or infer requirements or purchase
intent. The Operator remains responsible for a concise, natural greeting, a
brief explanation of the managed website service, and one useful question. No
deterministic Hostd-authored reply is sent. If the Operator is already busy,
the attributed inquiry queues as a fresh canonical turn so its protected intent
cannot be discarded by ordinary soft steering.

A dedicated inbound number advertised only by one Meta campaign is the stronger
future boundary because the signed Sendly destination itself becomes an
independent campaign partition. If adopted, give that number its own encrypted
relay partition and exact Hostd campaign binding; do not reuse a general
business line or infer attribution from a shared number. Provisioning or
changing a provider number is a separate reviewed activation and is not part of
the source integration described here.

## Scoped Gmail tools

A target with `gmailToolsOnly: true` exposes four short runtime tools:

- `gmail_search` searches threads available to the current context.
- `gmail_read` returns one sanitized thread after the same context check.
- `gmail_draft` creates a reply or new-message draft, or updates only the body
  of a previously returned draft.
- `gmail_send` sends only a previously returned draft.

The host keeps OAuth outside the runtime. New messages accept one exact verified
contact and do not expose CC or BCC. Reply subjects come from the provider
thread. Draft recipient and thread bindings cannot be changed after creation,
and delivery rechecks recipient, subject, thread, body digest, and attachment
absence before sending. Provider message and thread IDs are stored with an
idempotent receipt. Ambiguous delivery outcomes stop for operator review rather
than retrying automatically.

When this setting is enabled, generic email adapter delivery fails closed; the
runtime must save a draft and may then send that exact draft autonomously within
the verified context.

## Read-only store tools

`storeReader` lets an exact context read one Shopify store through Hostd:

```json
{
  "storeReader": {
    "apiVersion": "2026-10",
    "stores": [{
      "id": "example",
      "shopDomain": "example-store.myshopify.com",
      "clientIdEnv": "EXAMPLE_STORE_CLIENT_ID",
      "clientSecretEnv": "EXAMPLE_STORE_CLIENT_SECRET"
    }],
    "grants": [{
      "targetId": "front-desk",
      "contextId": "front-desk:relationship:relationship-example",
      "storeId": "example"
    }]
  }
}
```

- The granted agent gets `store_sales`, `store_stock` and `store_products`.
  They run fixed queries, never select customer fields, and return totals and
  product rows. Neither the agent nor its request can choose the store.
- `store_weekly_check` combines sales and stock into one finished message. Code
  writes every sentence with a figure. It lists items with 14 days or less left
  and reports a failed read as failed, never as zero.
- To send it on a schedule, create a routine with exactly the text
  `Send me the weekly store check.` (see Scheduled wakes below). For an agent
  with a store grant, Hostd marks that routine `weekly_store`. The runtime then
  writes the message itself and asks the model only for one suggestion, when
  something needs attention. A suggestion that fails, takes over 60 seconds or
  contains a number, I, we or our is left out, and the figures still go out. The message
  appears in the owner's app chat. If neither sales nor stock could be read, the
  message says so and the run counts as failed, without a retry. Deploy a
  runtime image that accepts `weekly_store` before the Hostd that sends it.
- Hostd keeps the client ID, secret and access token. The container receives
  only a capability for these routes. Hostd does not write store data to disk,
  but tool results become part of the agent's own conversation history.
- Hostd refuses an app with any scope beyond `read_inventory`,
  `read_locations`, `read_orders` and `read_products`. Use a dedicated app.
- Authentication uses Shopify's client credentials grant, which works only for
  stores in the same Shopify organization as the app.
- If Shopify refuses order access, `store_sales` returns
  `store_orders_access_denied`. Stock and products keep working, without a
  days-left estimate. Hostd logs Shopify's explanation.
- Test orders are left out unless the store sets `includeTestOrders: true`.
- Results set `complete: false` when a store exceeds the paging limits.

### Description proposals

Set `descriptionProposals: true` on a store to let its agent propose product
descriptions. It is off by default. **Hostd cannot change a store yet:** a yes
is recorded and nothing is published.

- The agent gets `store_propose_description` and `store_proposals`. It can
  propose a description and see the outcome, but has no route to answer.
- The tool makes the agent list missing basic facts, such as size, and refuses
  to make a card until the owner has been asked. This relies on the agent
  reporting honestly; the owner still has to check the text.
- Only an account with the `owner` role sees and answers cards, through the
  signed web app routes `GET /v1/app/approvals` and
  `POST /v1/app/approvals/decide`. A yes in chat does not count.
- Each answer covers one exact text, once, within 24 hours. A new proposal for
  the same product replaces the open one.
- Each agent context can have 10 open proposals and make 50 in 24 hours,
  including any that were replaced.
- A card is made only when the page's current HTML is nothing but `<p>` and
  `<br>` without attributes, or empty. Replacing any other page could lose
  photos, links, lists or tables, so the agent gives the owner the text to
  paste in instead.
- On a yes, Hostd reads the product again. If its description changed, the yes
  does not count and the owner gets a new card, or no card if the page now has
  formatting.
- Unlike store reads, proposals are saved: Hostd's database keeps the product
  title and both descriptions. Records older than 30 days are deleted the next
  time that Hostd handles a proposal.

## Host-owned OpenAI models

Top-level `openAi` moves selected OCI runtimes onto one Hostd-owned Responses
API path. The organization API key stays in Hostd. Each runtime receives only a
capability derived for its own context and a Hostd proxy URL, and cannot reuse
that capability for another relationship.

```json
{
  "openAi": {
    "apiKeyEnv": "OPENAI_ORGANIZATION_API_KEY",
    "scope": {
      "mode": "all",
      "contextIds": []
    },
    "defaultModel": "gpt-5.6-luna",
    "contextModels": {
      "front-desk:synthetic-quality-critical": "gpt-5.6-sol"
    },
    "monthlySpendCapCents": 2500,
    "maximumOutputTokens": 32768,
    "maximumConcurrentPerContext": 1,
    "maximumConcurrentGlobal": 6
  }
}
```

`defaultModel` applies to every OpenAI-scoped context without an exact
`contextModels` entry. Hostd defaults existing and future contexts to
`gpt-5.6-luna` with `max` thinking, while still allowing an exact context to be
assigned `gpt-5.6-sol` with `xhigh` thinking. Each proxy request must use the
model and thinking assigned to its authenticated context, stream its response,
disable response storage, use the default service tier, and stay at or below
`maximumOutputTokens`. Hostd rejects `openai-codex`, hosted OpenAI tools, model
substitution, thinking changes, and stateful response fields before contacting
OpenAI. The runtime also disables provider retries. Workspace model settings
cannot override the Hostd selection. Existing Workers AI configuration may
remain in place, but it is not selected while `openAi` is configured.

The monthly cap is a hard UTC-calendar-month reservation ledger in SQLite. Before
each call, Hostd atomically reserves the selected model's published worst-case
cost for the full supported input envelope and configured output bound, using
the highest applicable pricing tier. At the documented rates, the 32,768-token
output bound reserves $11.48304 for Sol and $0.583983 for Luna. Recheck Sol's
promotional pricing before November 21, 2026. A completed response with verified
usage settles to its measured model-specific cost. A timeout, disconnect,
missing terminal usage, model mismatch, or other ambiguous result keeps the full
reservation charged and is never retried by the proxy. The operator status
endpoint and CLI show the shared cap, remaining reservation envelope, and usage
broken down by model; they do not store prompts or completions in the accounting
table.

For a guarded cutover, first use `scope.mode: "contexts"` with one exact isolated
synthetic context. This mode may temporarily coexist with the old target model
defaults for contexts outside the list; selected contexts still receive only the
pinned API path. Stop normal delivery, preserve the database and workspaces,
restart the selected runtime, and run a no-customer-send canary. Confirm the
request reached the organization API project, used the exact configured model
and thinking, stayed within the output bound, and settled in Hostd's ledger. Then
remove the target's old model defaults, change the scope to `all` with an empty
context list, and replace the remaining idle runtimes. All-scope configuration
rejects legacy target model defaults so a personal subscription cannot remain as
a hidden fallback. Roll back by restoring the sealed configuration and build;
the same SQLite database, queues, histories, and runtime workspaces remain in
place.

To give one existing private Operator a quality-first Sol exception, add only
its exact durable context ID to `contextModels`, drain new work, stop that idle
context, and run a no-customer-send canary before resuming it. Unknown contexts
and assignments outside a limited canary scope fail at startup instead of
silently using the default model.

## Per-principal Cloudflare Workers AI

Hostd can pin one exact, known phone principal to an allowlisted Cloudflare
Workers AI model while every other context keeps the target's default model.
The Cloudflare account token stays in the host process. The selected OCI
runtime receives only a context-scoped Hostd capability and a loopback proxy
URL; that capability cannot select another model or be reused by another
principal.

```json
{
  "workersAi": {
    "accountId": "0123456789abcdef0123456789abcdef",
    "apiTokenEnv": "CLOUDFLARE_WORKERS_AI_API_TOKEN",
    "analyticsTokenEnv": "CLOUDFLARE_ACCOUNT_ANALYTICS_TOKEN",
    "analyticsPollSeconds": 900,
    "allowedModels": ["@cf/zai-org/glm-5.2"],
    "limits": {
      "windowSeconds": 900,
      "maximumRequestsPerContext": 12,
      "maximumTokensPerContext": 1000000,
      "maximumRequestsGlobal": 60,
      "maximumTokensGlobal": 5000000,
      "maximumConcurrentPerContext": 1,
      "maximumConcurrentGlobal": 4
    }
  },
  "routing": {
    "actorTarget": "front-desk",
    "knownPhonePrincipals": [
      {
        "phone": "+15555550123",
        "name": "Example Owner",
        "model": {
          "provider": "cloudflare-workers-ai",
          "id": "@cf/zai-org/glm-5.2"
        }
      }
    ]
  }
}
```

Model routing is derived from the routing-key-protected phone principal and
requires a phone-only durable context. A mixed-source context, an unknown
principal, a different model ID, or a capability from another context fails
closed. The principal override is applied after `targets[].runtimeEnv`, so the
target defaults remain authoritative for all contexts without an exact
override. Changing the override also changes the effective runtime version and
recreates that context's immutable container on its next wake without replacing
its durable workspace.

Hostd persists metadata-only Workers AI accounting in fixed windows. The
default window is 15 minutes. It records allowed, rejected, completed, failed,
aborted, and in-progress requests plus provider-reported prompt, cached-input,
completion, and total tokens. It never stores prompts or completions in the
usage tables. Before making an upstream call, Hostd atomically enforces
per-context and global request, prior-token, and concurrent-request limits.
Rejected calls return HTTP 429 with `Retry-After`; a context capability cannot
evade the limits by selecting another model or context.

An optional, separate Cloudflare token with only Account Analytics Read lets
Hostd reconcile the allowlisted models against Cloudflare's authoritative
15-minute request, input-token, output-token, and neuron aggregates. The poll
defaults to every 15 minutes with a six-hour lookback so delayed provider rows
are updated. Those provider buckets are account/model totals and can include a
direct canary or another REST caller; the local endpoint buckets remain the
source of truth for traffic that crossed Hostd. The analytics credential stays
in the host process and is never included in an OCI runtime.

Authenticated `GET /v1/status` and the `status` CLI expose the eight most
recent local and provider windows, the current per-context totals, configured
limits, and the last provider-poll result. This supports a 15-minute abuse
monitor without persisting private message content.

## Scoped Pages-style site previews

When top-level `sites` is configured, a project may bind one or more exact
TinyFat Sites to its verified principal/project scope. The runtime then receives
one `site_deploy` tool and a context capability that is valid only at Hostd. A
multi-site context must name the exact configured site slug on every deploy;
Hostd never chooses an implicit default. A grant may fix `previewHostname` to
the exact `<site-slug>.<preview-apex>` root only when `allowedBranches` is exactly
`["main"]`; otherwise Pages-style branch preview hosts remain the default. The
runtime does not receive a Sites admin bearer, agent tools token, Cloudflare
token, or the Hostd signing key.

```json
{
  "sites": {
    "publishUrl": "https://publish.example.com",
    "previewApex": "example.com",
    "previewNamespace": "example-sites-preview",
    "productionNamespace": "example-sites-production",
    "capabilityPrivateKeyEnv": "SITES_CAPABILITY_PRIVATE_KEY",
    "capabilityKeyId": "hostd-example-1",
    "capabilityTtlSeconds": 60,
    "relationshipFactory": {
      "maximumSites": 1,
      "artifactKinds": ["static"]
    }
  },
  "routing": {
    "knownPrincipals": [
      {
        "email": "customer@example.com",
        "projects": [
          {
            "slug": "website",
            "name": "Example website",
            "siteDeployment": {
              "grantId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              "customerId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              "projectId": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              "siteId": "11111111-1111-4111-8111-111111111111",
              "siteSlug": "example-business",
              "artifactKinds": ["static", "worker"],
              "allowedBranches": ["*"]
            }
          }
        ]
      }
    ]
  }
}
```

Hostd resolves the caller from its durable context, ignores caller-selected
site/customer identity, validates the exact Git branch and workspace-relative
artifact directory, rejects links and special files, enforces file and byte
limits, creates a deterministic archive, and signs a short-lived Ed25519
capability bound to immutable grant/customer/project/site IDs, branch slot,
host-derived source commit, preview environment/namespace/hostname, artifact
digest, actor reference, expiry, and idempotency key. Hostd requires the
requested artifact to live inside one clean Git repository on the requested
branch. That repository may be an isolated project nested under the relationship
workspace; conversation logs, memory, credentials, and unrelated projects stay
outside its Git root. The runtime cannot supply the signed SHA. Sites Publish
independently verifies those claims against site custody and recomputes the
artifact digest.

Preview hostnames follow the Cloudflare Pages shape:
`<branch-label>.<site-slug>.tinyfat.dev`. Here `site-slug` is the actual
business/project slug, not a literal `business` namespace. Lossy or long Git branch
names receive a deterministic SHA-256 suffix so two exact branches cannot
collapse into one hostname. The initial runtime tool is preview-only;
production promotion remains a separate control-plane action bound to an
accepted artifact.

An existing direct-SMS `intake` context may receive exact Sites bindings through
host-owned `routing.knownPhonePrincipals`. Use legacy `siteDeployment` for one
binding or `siteDeployments` for a nonempty array. To let that same verified
context create future sites without another config edit or restart, configure a
`siteFactory` with one exact `customerId`, `userId`, and bounded `maximumSites`.
The runtime then receives `site_create` and `site_deploy`; Hostd assigns and
persists each site/project/grant identity before asking Sites Publish to create
only that signed metadata. The factory is fixed to main-branch root review hosts
under `sites.previewApex` and cannot configure DNS/custom domains, billing,
promotion, deletion, or another user/customer scope.

For the normal Operator path, top-level `sites.relationshipFactory` removes the
need for a per-principal config entry. Before exposing either Sites tool, Hostd
creates a durable relationship factory keyed by the authoritative context and
principal scope, then asks Sites Publish through a signed `relationship:ensure`
capability to provision one real, non-contacting custody user and customer row.
Only an exact active receipt enables `site_create` and `site_deploy`. The default
and current maximum is one static main-branch root preview. Failed or interrupted
provisioning retries the same relationship/customer/project/grant identity;
conflicting identities and cross-context reuse fail closed.

The phone address remains in encrypted host-owned routing state and is matched
through the routing-key-derived principal hash; it is never copied into Sites
custody or the runtime. The runtime receives only the same context-scoped Hostd
capability used by configured email/project contexts, never provider
credentials or the signer.

The host signer may be loaded from either `sites.capabilityPrivateKeyEnv` or
`sites.capabilityPrivateKeyFile`, but never both. Prefer the file form for a
resident Hostd: keep the Ed25519 PEM in a host-owned, mode-restricted path and
do not mount it into the OCI runtime.

## Commands

```bash
troublemaker-hostd serve --config /etc/troublemaker-hostd/config.json
troublemaker-hostd poll-once --config /etc/troublemaker-hostd/config.json
troublemaker-hostd provision-rocketchat --config /etc/troublemaker-hostd/config.json
troublemaker-hostd provision-mattermost --config /etc/troublemaker-hostd/config.json
troublemaker-hostd provision-zulip --config /etc/troublemaker-hostd/config.json
troublemaker-hostd import-legacy-checkpoint \
  --config /etc/troublemaker-hostd/config.json \
  --checkpoint /var/lib/legacy-inbox/checkpoint.json \
  --key-file /etc/legacy-inbox/state.key
troublemaker-hostd mcp-rehome-context --config /etc/troublemaker-hostd/config.json \
  --context <legacy-context-id>
troublemaker-hostd mcp-handoff --config /etc/troublemaker-hostd/config.json \
  --context <context-id> --direction inbound --name "MCP client"
troublemaker-hostd mcp-list --config /etc/troublemaker-hostd/config.json \
  --context <context-id>
troublemaker-hostd mcp-revoke --config /etc/troublemaker-hostd/config.json \
  --context <context-id> --direction <handoff|inbound|outbound> --id <id>
troublemaker-hostd status --config /etc/troublemaker-hostd/config.json
```

`serve` binds its API to loopback by default. OCI ports must also be published
on loopback only. Do not expose the host API or child gateway ports publicly.

## One-time MCP handoffs

An optional `mcp` listener supports two relationship-scoped connection
directions. A handoff can be created only for a context with one exact verified
route and one verified participant. Phone ingress derives an opaque context ID
from the target, native thread, principal, and project, so two relationships
can never collapse into a shared intake runtime. Hostd freezes that route,
principal, project, target, relationship-Operator context, and safe recipient
hint into a durable relationship record; later route ambiguity, context drift,
or participant drift fails closed.

Legacy phone routes must be rehomed before they may create or use an MCP
handoff. Drain Hostd, wait for the exact context and OCI runtime to stop, stop
the Hostd listener, and run `mcp-rehome-context` as the Hostd state owner
(including its rootless container environment) while the route still has
exactly one verified participant. The command rejects a live Hostd listener or
any other OS identity, atomically moves every context-owned SQLite row,
preserves the port and durable workspace, records a `context_rehomes` audit
entry, and retains the old stopped container as a rollback artifact. It never
accepts a recipient or raw contact address. A legacy context named in
`scheduledWakes.contextIds` is rejected until that exact host-owned schedule
configuration is migrated under the same maintenance window, preventing a
silent scheduling-ownership split.

An inbound grant exposes one tool, `message_tinyfat`. It durably queues an
idempotent message for the relationship's Operator. TINYFAT projects that
message into the relationship's exact private channel before waking only that
context's OCI runtime. It does not proxy the runtime's general MCP server and
cannot directly read files, run commands, enumerate channels, choose a
recipient, or send a user-facing message. During that turn Hostd denies every
host-managed messaging/control surface except delivery to the relationship's
exact active phone conversation. The Operator remains the author and decision
maker. Its phone delivery is linked back to the message event and provider
message receipt. A durable unique origin fence permits at most one provider
delivery for one MCP message event, including when an Operator attempts a
second body after the first send.

An outbound connection lets that same relationship Operator use one remote
HTTPS MCP server. Hostd encrypts the upstream credential and adds it only at
the host proxy. Pending handoffs and completed connections are independently
revocable.

A bidirectional Vellum handoff creates both sides in one relationship-bound
transaction. The human may provide a final remote HTTPS MCP endpoint for an
immediate outbound connection, or paste an MCP configuration block or public
repository URL for review. Review-only material is projected into the exact
private channel and queued to that same Operator only after the projection is
durable. `VELLUM_API_KEY` and the original setup material remain separately
sealed at Hostd; neither is copied to the runtime, channel, or legacy agent
record. A repository URL is never treated as if it were already an MCP
endpoint.

```json
{
  "mcp": {
    "edge": {
      "host": "127.0.0.1",
      "port": 3121,
      "issuerSecretEnvs": {
        "crawdad-cf": "TROUBLEMAKER_HOSTD_MCP_CRAWDAD_ASSERTION_SECRET",
        "fat-platform": "TROUBLEMAKER_HOSTD_MCP_FAT_ASSERTION_SECRET"
      },
      "audience": "troublemaker-hostd-mcp",
      "issuers": ["crawdad-cf", "fat-platform"]
    },
    "publicBaseUrl": "https://crawdad.example.com/mcp",
    "handoffBaseUrl": "https://app.example.com/connect",
    "handoffTtlSeconds": 3600,
    "maximumRequestBytes": 2097152,
    "maximumResponseBytes": 8388608
  }
}
```

The URL fragment capability is exchanged exactly once for an HttpOnly handoff
session. One-time, session, and inbound bearer values are stored only as SHA-256
digests. Outbound credentials use the existing routing-key envelope and never
enter the runtime, its workspace, or model context. A runtime receives only
exact context- and relationship-scoped Hostd capabilities and loopback proxy
URLs. Remote destinations must be HTTPS without credentials, query, or fragment;
Hostd resolves and pins one public address, rejects mixed or special-purpose DNS
answers, bounds request and response bodies, and does not follow redirects.

Keep the MCP listener on loopback and expose it only through the two signed
edge services. Each issuer has a distinct HMAC key. Assertions bind issuer,
audience, method, exact path, request body, bearer digest, timestamp, and a
durably consumed nonce. `crawdad-cf` may
reach only the MCP resource proxy, while `fat-platform` may reach only handoff
session and completion routes. The browser receives no Hostd assertion secret,
and the URL capability is never accepted as a completion credential.

## Authenticated web app gateway

An optional `webApp` listener connects an authenticated product surface to the
existing Hostd principal/project model. The product server signs the verified
account subject, normalized email, selected agent route, method, exact path,
body digest, timestamp, and one-time nonce with HMAC-SHA256. Hostd accepts only
short-lived assertions and requires the subject, account email, and agent route
to match one exact host-owned account binding. The binding then selects an
existing principal, named agent identity, and OCI target. A request can choose
only a project that already belongs to that principal.

```json
{
  "webApp": {
    "host": "127.0.0.1",
    "port": 3120,
    "assertionSecretEnv": "TROUBLEMAKER_HOSTD_WEB_APP_SECRET",
    "issuer": "fat-platform",
    "audience": "troublemaker-hostd-web",
    "assertionTtlSeconds": 60,
    "maximumRunSeconds": 3600,
    "accountBindings": [
      {
        "accountEmail": "product-login@example.com",
        "subject": "00000000-0000-4000-8000-000000000001",
        "principalPhone": "+15555550123",
        "role": "owner",
        "agent": {
          "id": "scout",
          "name": "Scout",
          "slug": "scout",
          "email": "scout@example.com",
          "targetId": "front-desk"
        }
      }
    ]
  }
}
```

`webApp.websitePaintEnabled` (default `false`) turns on WebsitePaint. When it is
on, the session reports `capabilities.paint` for non-viewer accounts whose
project has a preview site, and `POST /v1/app/canvas?project=` accepts
`{png_base64, site_slug, prompt?, markup?}`: canonical base64 of a structurally
valid PNG (IHDR first, at most 4096 px per side and 4 Mi pixels, valid CRCs,
IDAT, terminal IEND) up to 4 MiB, an exact site slug from the authorized
session, and an optional 4 KiB prompt. Without `markup`, Hostd uploads through
the scoped runtime's own `/api/v2/agents/current/upload` as
`websitepaint/<site-slug>/latest.png` (replaced each time). Optional draw-on-site
`markup` is a strictly bounded page URL, viewport, scroll/origin and element
summary. Its HTTPS origin must exactly equal that authorized site's review
preview; Hostd uploads the transparent marks as
`websitepaint/<site-slug>/markup.png` and labels page text as untrusted content
in the turn. Both modes then steer the project to change and deploy only that
exact review preview. The route returns `202` without holding the turn stream;
a busy runtime returns `409`. Otherwise it returns `404 paint_not_available`.

Every `accountBindings` entry names one durable agent for one verified product
account. The mailbox local part must match `agent.slug`; production can use the
deployment's dedicated agent-mail domain. `operator` is a role, not a default
identity or mailbox. A binding configures exactly one of
`principalPhone` or `principalEmail`. A phone binding projects the web app onto
the one existing Hostd phone relationship for that configured human, including
its durable workspace and private Zulip room. It fails closed if that
relationship has not been created yet or resolves to more than one context. An
email binding retains the per-principal/per-project web behavior for products
that do not use the shared phone.

One account may bind several agents through the same `principalEmail`, each on
its own target. Only the target named by that principal's
`routing.knownPrincipals[].targetId` then holds site deploy authority for its
projects; the other agents receive no site bindings or site factory. Removing
an agent's binding does not give that authority back.

A message sent from the app keeps its runtime awake after the page closes, for
at most `webApp.maximumRunSeconds` (default `3600`). A context holds at most
four such streams; a fifth returns `429 too_many_runs`.

The principal and target must already exist. For a phone binding, the target
must match `routing.knownPhonePrincipals[].targetId`. These bindings authorize
a Fat Platform route; they do not provision a context or use the legacy
Supabase `agents` table. Hostd creates or wakes the already-scoped runtime
through its normal fenced scheduler.

The listener must remain on loopback. If a remote product server needs it,
publish only this listener through an authenticated outbound tunnel; never
publish the Hostd operator API or a child runtime port. The shared assertion
secret belongs only in the product server and Hostd host environments. It must
not enter a browser, model context, runtime environment, or workspace.

The gateway returns redacted session, named-agent, project, and capability
metadata. It proxies only the portable status, awareness, live-stream, message,
stop, and shared-desktop routes, and serves routines itself without the runtime.
It does not accept caller-selected context IDs, runtime ports, target IDs, or
Sites grant identifiers. Message bodies remain
authored by the authenticated user or agent; the gateway supplies routing
metadata but never writes visible fallback text.

An OCI target may opt into the persistent shared desktop:

```json
{
  "computer": {
    "enabled": true,
    "display": ":1",
    "websocketPort": 6901
  }
}
```

The immutable runtime image starts loopback-only TigerVNC and websockify around
an X11 XFCE desktop and a persistent Chromium profile under `/data`. The child
gateway is the only process that can reach websockify, and Hostd is the only
process that can reach the child gateway. The browser therefore receives the
desktop over the same signed account/agent route as chat; neither VNC nor a
runtime port is public.

Hostd installs a pinned, checksum-verified Cua Driver binary and one bounded MCP
server into computer-enabled workspaces. Its full-desktop X11 actions are
visible in the streamed desktop, including the agent cursor overlay. Screenshot
image blocks are preserved for the model. When an owner or operator takes over,
Hostd stops the current web turn, writes a 90-second renewable lease outside
the agent workspace, and the MCP bridge refuses CUA calls until control returns
or the lease expires. Viewer accounts can watch but cannot take control.

## Routing

Ordinary Gmail identity comes only from normalized `From`, `To`, and `Cc`
envelope headers. Hostd removes the configured inbox and every exact domain in
`gmail.internalDomains`, then requires exactly one external address. Zero or
multiple external candidates are durably quarantined and left unread before a
principal, route, context, or event can be created. Message bodies and quoted
text never supply routing identity.

An existing native thread binding only wins when that one external participant
is already explicit in the binding. An unexpected participant is quarantined
and left unread; it cannot inherit or rebind another principal's context. A new
external participant becomes a private principal. A new thread routes to that
principal's sole known project when there is exactly one, otherwise it routes
to the principal's private `intake` scope. Project membership is control-plane
configuration: runtimes cannot name, move, or merge their own scope. There is
no global customer context and no privileged master runtime.

```json
{
  "routing": {
    "actorTarget": "front-desk",
    "knownPrincipals": [
      {
        "email": "customer@example.com",
        "targetId": "scout",
        "projects": [{ "slug": "website", "name": "Company website" }]
      }
    ],
    "knownPhonePrincipals": [
      {
        "phone": "+15555550123",
        "targetId": "scout"
      }
    ]
  }
}
```

Every target uses the `oci` driver and may carry its own named agent identity,
template, mailbox, and durable context directory. `actorTarget` is the fallback
for an unknown principal; each configured email or phone principal may select a
different target. One runtime is lazily created per principal/project scope.

## Direct SMS

An optional `phone` connector consumes signed provider webhooks through either
a dedicated loopback listener or an authenticated durable edge relay. In relay
mode, Hostd makes outbound pull requests; no Hostd listener is public. Relay
records are encrypted before edge storage, and Hostd independently rechecks
the original provider signature after decrypting them. Direct-listener mode
must publish only the webhook listener through a narrowly routed HTTPS reverse
tunnel. The Hostd API and child gateway ports remain loopback-only in both
modes.

The connector fails closed when its signature or relay secrets are absent,
filters to its one configured sender, and supports direct SMS text only. Group
markers, multiple recipients, media, MMS, and unknown event shapes are
quarantined before they can create a context.

A configured direct correspondent is routed from the shared TinyFat number to
that human's `knownPhonePrincipals[].targetId`. When a web account binding uses
that same `principalPhone`, phone, Zulip, and `/app` all project onto the exact
same relationship context rather than parallel chat histories. An unknown
correspondent falls back to `actorTarget` for intake. Each native phone
relationship receives one private, durable OCI context. Hostd stores the
contact address encrypted and gives the runtime only
a redacted label plus an opaque `phone-…` target. The runtime cannot see
provider credentials, the business number, the contact number, or
recipient-selection fields.

Agent-authored replies use `send_message` against the opaque target. Hostd
rechecks context ownership and opt-out state, resolves the encrypted direct
recipient, pins the message body to an idempotency key, and calls the provider.
An ambiguous provider result is held for operator review instead of retried.
Harness errors, greetings, and status text are never sent to the phone thread;
all visible replies must come from an agent tool call.

The example Zulip configuration uses reserved `+1 555` fixtures. Keep real
numbers, API keys, webhook secrets, tunnel hostnames, and deployment receipts
in host configuration or a private operations repository.

### Tool-free direct phone API agent

`phone.apiAgent` is an optional exact-sender feature flag layered on the
runtime-backed phone path. Only senders listed in protected
`phone.apiAgent.featureSenders` enter the tool-free API-agent path. Every other
signed direct sender continues through the existing website-bot routing path,
including its current known-principal mapping or default intake fallback.
Feature senders cannot choose or contact another destination; Hostd retains the
same exact conversation target and encrypted reply recipient for the turn. The
feature flag itself is positive authority for this one host-direct model/reply
path. It does not remove `phone.deliveryHolds` or reopen runtime/tool delivery;
those holds remain authoritative for the existing website-bot path.

The two mode commands are case-insensitive:

- `/config` switches that sender's durable session into model-advisor mode and
  immediately sends Hostd-owned help from a short-TTL durable catalog cache.
  The help shows the committed current selection plus every cached `name` and
  one-line `about`; it never waits on Luna or the local gateway. Hostd refreshes
  `/v1/models` in the background and retains the last validated copy when the
  gateway is unavailable. Only after help is provider-accepted does Hostd try
  one separately bounded, low-reasoning Luna greeting; timeout or failure is
  silently skipped while a bounded diagnostic token remains in the private ledger.
- In config mode, an exact case-insensitive catalog `name` or `id` switches
  deterministically without Luna. Fuzzy requests alone reach Luna, which may
  select only one cached authenticated ID. Hostd owns all menu and switch
  confirmations, so `(current)` always reflects committed state.
- `/chat` switches the same durable session into chat mode. It receives a
  deterministic Hostd confirmation, never enters model history, and Hostd sends
  the selected catalog ID as the next Chat Completions `model` value.

Each model change increments a durable model generation. Chat history includes
only completed chat turns from that exact generation, so switching away and
back starts another clean thread and no local model sees another model's
replies. Local chat requests contain only user/assistant messages plus the
current user turn. Hostd sends no system/developer persona prompt; personality
comes from the gateway's selected steering. A definitive provider SHAFT content
rejection may append one carrier-safe user rewrite instruction and make one
replacement send. A second rejection fails closed, and ambiguous outcomes are
never retried.

Each newly accepted feature-sender inbound SMS and each exact provider-accepted
outbound SMS body enters the existing private SMS feed through the TINYFAT Zulip
projector. Projection events are already completed and never enter a model
runtime. Their payload is only the standard SMS sender, recipient, message body,
and conversation envelope; model, reasoning, generation, retry, and trace state
remain private. Existing turns are not backfilled when this behavior is enabled.

The direct agent receives no tools. Its response does not enter a runtime and
cannot call `send_message`. Hostd durably records each inbound turn, records any bounded model result, and
makes direct provider attempts only to the encrypted conversation recipient.
Deterministic help, exact switches, and mode confirmations make no model call. Provider status
webhooks update the same durable turn. STOP/opt-out and the existing direct-only,
signature, relay, duplicate, and recipient-custody checks remain authoritative.

`localCatalog` must be exact loopback HTTP at `/v1`, authenticate with a
host-owned environment secret, cap catalog and chat responses, and return
unique bounded `id`, `name`, and `about` fields. Chat responses must echo the
selected catalog ID as their model identity. Reach a remote loopback gateway
only through a separately protected encrypted tunnel; never widen the listener.

Synthetic configuration shape:

```json
{
  "phone": {
    "apiAgent": {
      "featureSenders": ["+15555550123", "+15555550124"],
      "advisorModel": "gpt-5.6-luna",
      "defaultModel": "example-local",
      "localCatalog": {
        "baseUrl": "http://127.0.0.1:19043/v1",
        "apiKeyEnv": "EXAMPLE_LOCAL_MODEL_TOKEN",
        "maximumOutputTokens": 150,
        "repetitionPenalty": 1.1,
        "requestTimeoutMs": 60000,
        "maximumRequestBytes": 65536,
        "maximumCatalogBytes": 65536,
        "maximumModels": 16
      },
      "maximumHistoryMessages": 24,
      "maximumReplyCharacters": 1200,
      "maximumOutputTokens": 1024,
      "catalogTtlSeconds": 60,
      "configNudgeTimeoutMs": 10000,
      "pollIntervalSeconds": 1
    }
  }
}
```

Keep real `featureSenders`, gateway coordinates, and gateway tokens only in
protected host configuration. A feature sender may use only this one API-agent
conversation; the mode commands do not select another phone number, agent,
runtime, URL, credential, or Hostd target.

## Loop iMessage sender

An optional `loop` block adds LoopMessage as an iMessage transport for the
existing phone lane, and requires the `phone` block. One person has one
conversation. Loop keeps its own provider thread and `phone-*` reply target,
but its route joins the person's single active SMS conversation context for
the same phone principal and configured SMS provider. If there is no such SMS
conversation, more than one, or any principal, target, or context mismatch,
Loop inbound is quarantined rather than given a new context. Inbound text
becomes an ordinary `phone` event in that shared context. Replies use the
existing `/v1/outbound/phone` path, which sends over the transport of the
`thread_target` being answered. Zulip projections are labelled iMessage.

For `phone.apiAgent.featureSenders`, Loop inbound enters the same direct phone
agent session as SMS. The canonical SMS conversation owns the session, mode,
model generation, and history. Each turn records the edge it arrived on as its
reply transport, so the agent answers an iMessage over Loop (pinned to
`channel: "imessage"`) and an SMS over SMS from one shared history.

Loop authenticates webhooks with the Authorization header value configured
in its dashboard. Hostd compares that value, raw or as a Bearer token, in
constant time. It dedupes on `webhook_id` and acknowledges quickly. Receipts
(`message_scheduled`, `message_sent`, `message_delivered`, `message_failed`)
only update outbox status. They carry Hostd's own outbound text and never wake
the agent. Only direct, text-only `message_inbound` events with
`channel: "imessage"`, an exact `allowedContacts` number, and, when `senderId`
is configured, an exactly matching `sender` are queued. SMS, RCS, or fallback channels, groups, any non-empty or
malformed `attachments`, audio, email contacts, missing or other senders, and
unknown events are recorded and dropped. Group, read-receipt, fallback,
media, and typing semantics are not supported. STOP and
START share the phone opt-out state. Sends refuse any number outside the
allowlist.

The ingress listener is loopback-only. Expose it through the same protected
edge as other webhooks, and keep the real allowlist, sender ID, and secrets
only in protected host configuration.

```json
{
  "loop": {
    "senderId": "example-sender-id",
    "allowedContacts": ["+15555550123"],
    "webhookSecretEnv": "LOOP_WEBHOOK_AUTHORIZATION",
    "apiKeyEnv": "LOOP_API_KEY",
    "ingress": { "host": "127.0.0.1", "port": 3101, "path": "/webhooks/loop" }
  }
}
```

## Website chat relay

An optional `webChat` relay connects a public website chat to the same private
Zulip relationship model. The browser talks only to the website: it receives
an opaque HttpOnly session and never receives a Zulip credential, Hostd token,
or runtime capability. The website stores authenticated AES-GCM envelopes in a
private relay queue; Hostd polls that queue, binds each browser session to one
durable principal/project context, and projects the inbound message into the
context's private Zulip channel through TINYFAT. Operator replies remain
agent-authored `send_message` calls in Zulip and are mirrored back to only the
bound browser session through a durable Hostd outbox.

Configure the relay with a scoped bearer token and a base64-encoded 32-byte
encryption key shared only by the website server and Hostd. `webChat` requires
Zulip so every session has one private topic-free channel and the configured
members—including resident collaborator agents—are reconciled by the normal
Zulip provisioner. Hostd itself remains loopback-only.

Website forms and other server-owned relays still enter through the native
Gmail inbox. Configure a `gmail.contactRelays` entry with the relay sender,
shared HMAC secret environment variable, and control-plane-owned project. This
verified path remains separate from ordinary envelope candidate selection. A
verified relay may substitute its one exact signed `Reply-To` address as the
customer principal and may supply a display label. A matching relay sender with
missing, invalid, or mismatched signature headers is quarantined. The form
never calls the operator workspace directly.

Host-owned `gmail.alwaysTo` recipients are added to every scoped draft as
visible To participants, while `gmail.alwaysCc` recipients remain visible Cc
participants. Runtimes cannot add, remove, or replace either list. Hostd binds
both recipient sets before send and emits matching plain-text and minimal HTML
alternatives without imposing a fixed content width.

The customer email is the durable identity. On its first verified submission,
Hostd lazily creates a new principal/project context and a fresh private
operator channel. Later native threads and form submissions from the same
normalized email reuse that stored context and numeric channel binding.
Human-readable channel names are labels only and never authorize reuse.

Ingress only journals work; it never waits for an agent turn. The scheduler
leases up to `scheduler.maxConcurrent` contexts globally and one turn per
context, then relies on fenced runtime heartbeats and completion receipts.
Expired pre-running leases are recovered after a crash only while they remain
below `scheduler.maximumAttempts`. Queued or expired pre-running work at that
limit is terminally classified as `dead`, retains its failure evidence, and is
not reported as runnable queue depth. A lease that expires after the runtime
reported `running` becomes `uncertain` and is not replayed, because an external
side effect may already have happened. Idle runtimes are
stopped after `scheduler.idleSeconds`, and the least-recently-active idle runtime is evicted
when a new context needs a full host's slot. While every slot is held by active
work, the event waits in the queue without using up a delivery attempt.
Workspaces remain durable.

Build `hostd/Containerfile.runtime` from a verified checkout and set
`immutableImage: true`. In that mode the runtime uses code baked into the image
and does not mount the mutable host checkout. `runtimeVersion` forces existing
containers to be replaced on their next wake. Target `skills` accepts one path
or an ordered array of read-only skill roots.

Set `hostGateway` to the address containers use for the host loopback proxy.
Docker commonly provides `host.containers.internal`; rootless Podman with
slirp4netns commonly uses `10.0.2.2`.

Hostd supports native `docker` and Podman-style engine commands. Docker
launches use its host-gateway mapping and remove only the deterministic stopped
context container before recreation. Podman launchers retain `--replace`,
`keep-id`, and rootless slirp host-loopback flags.

## Scheduled wakes for stopped contexts

`scheduledWakes.mode` defaults to `off`, which leaves every runtime's existing
attention watcher unchanged. `shadow` indexes and validates delayed prompts
without materializing an event or waking a context. An empty shadow
`contextIds` list observes all Hostd contexts; optional exact IDs narrow it.

`host` mode requires at least one exact `contextId`, or `webAppAccounts`
(below). Only those contexts move one-shot and periodic ownership to Hostd. Immediate prompts and legacy
`events/` schedules remain runtime-owned. Hostd reads only bounded regular
files under that context's derived `attention/queue/`, stores schedule
generations and deterministic periodic fire times in SQLite, revalidates the
source bytes before each occurrence, and atomically advances the schedule with
one unique queued event. A stopped context is cold-started through the normal
capacity manager and receives the occurrence on an authenticated
context-scoped `/scheduled-prompt/inbound` route.

`scheduledWakes.webAppAccounts` (default `false`, requires `webApp`) also hands
Hostd the schedules of every configured `webApp.accountBindings` agent in
`host` mode. The contexts are resolved once at startup, before first contact, so
a phone-bound account whose relationship does not exist yet is picked up by a
later restart. Heartbeat and compaction never start one of these agents while it
sleeps; they still run while it is awake. Explicit `contextIds` keep waking for
both. Turning this on restarts online containers, so do it while they are idle,
and deploy a runtime image that accepts scheduled `web-app:` prompts first.

`webApp.weeklyNotices` (`{url, tokenEnv}`, off by default, requires
`webAppAccounts` in `host` mode) tells the website when an owner's weekly store
check is finished, so the website can email them. Hostd posts only `{id, subject,
status}`: the run's ID, the account subject and `ready` or `failed`. It sends no
figures and needs no email key. `failed` means the run broke or
could read neither sales nor stock, and Hostd will not retry it. Each
owner gets at most one notice per agent in 20 hours. A failed call is retried for
12 hours, so the website must treat a repeated `id` and `subject` as one email.

`node hostd/src/weekly-problems.mjs <state.sqlite>` lists weekly store checks that
ended `uncertain` or `dead`, or are `stuck` (unfinished an hour after they were
received), and notices that are `unsent` after an hour or that Hostd `gave_up` on.
It opens the database read-only and prints one `kind id status` line each, with no
owner, store or error text. It lists a problem every time it runs, so whatever
sends the alert must remember what it already reported.

For contexts Hostd owns, the web app session reports `capabilities.routines` and
the gateway serves `GET /v1/app/routines`, `POST /v1/app/routines/create` with
`{text, days, time, timezone}` and `POST /v1/app/routines/delete` with `{id}`.
None of them starts a container. Hostd builds the cron expression itself and
rejects raw cron. An agent holds at most 20 routines, viewers can only list
them, and a context Hostd does not own returns `409 routines_not_available`. A
time skipped by daylight saving runs an hour later; a repeated time runs once.

Periodic downtime coalesces to at most the newest eligible slot inside the
grace window; backlog replay is bounded. Configured limits cap contexts per
scan, files and schedules per context, file/prompt size, due events per tick,
catch-up slots, hourly occurrences, cron frequency, and one-shot horizon.
Routines created through the app have their own allowance of 20 an hour.
One-shot sources are archived after durable materialization. A signed `noop`
action exists for isolated rollout canaries; it exercises cold start,
authentication, receipts, and idempotency without invoking a model or external
side effect.

Roll out only from `off` to zero-wake `shadow`, then one exact no-op canary,
and finally the intended bounded exact context set. Returning to `off` is the
runtime ownership rollback; the per-context runtime-version fence replaces an
online container before ownership changes, preventing dual timers.

## Rocket.Chat relationship work and Omnichannel conversations

When `rocketChat` is configured, hostd deterministically maps every durable
customer context to a native Omnichannel Contact, one private internal
relationship room, and one visible Operator bot identity. Each Gmail or Sendly
provider thread maps separately to a native Omnichannel conversation. The
Contact aggregates linked identities and conversation history; conversation
status, assignment, queues, monitoring, and analytics remain native Rocket.Chat
operations. The encrypted TinyFat awareness stream remains the durable
cross-conversation relationship record.

The immutable relationship-room slug is opaque; the provider-normalized
customer email is used only in the Contact and human-facing room metadata. The
room stores its Omnichannel Contact ID alongside the TinyFat customer channel
ID. Configured operator usernames are added through Rocket.Chat's native
private group membership. No Rocket.Chat credential enters a customer runtime.

Provider ingress uses the authenticated
`tinyfat/omnichannel/conversation` Business OS endpoint. Stock Rocket.Chat's
generic Livechat room-creation route is intentionally unsupported because it
erases the provider source to `api`. The TinyFat endpoint delegates contact,
visitor, routing, room, and agent handling to Community Omnichannel while
preserving `email` or `sms`. Hostd supplies `verified: true` only after its
identity layer has authenticated and journaled the exact endpoint.

Keep both native admin credential components in the host environment with
`rocketChat.adminUserIdEnv` and `rocketChat.adminTokenEnv`. A literal
`adminUserId` remains accepted for backward-compatible non-secret
configuration.

Every routed Gmail inbound and every successful agent-authored Gmail delivery
is atomically paired with a per-customer awareness sequence. A host-owned
projector posts each event into the room with its stable event ID, customer
channel ID, sequence, source, actor, visibility, direction, and delivery status
in TinyFat message custom fields. Replays are idempotent. Rocket.Chat is the
operational projection; the ordered awareness relationship remains the durable
TinyFat contract.

Hostd also owns one outbound Rocket.Chat DDP connection. It subscribes to the
operator account's private-room messages, discards system events and TinyFat
projections, and journals each real human message into the bound customer
context before waking that runtime. The runtime receives the message through
`POST /rocketchat/inbound`; it never receives the native Rocket.Chat credential.

The `rocket-chat:webhook` runtime adapter can read the current relationship
thread and explicitly post, edit, delete, reply in-thread, or upload through a
context-capability-scoped host proxy. Every operation is restricted to the
bound relationship room and visible Operator credentials; arbitrary Rocket.Chat
API routes and access to another customer's room fail closed.

Inbound operator attachments use the same boundary. The runtime receives only a
host-proxy URL naming the bound room message and file. Hostd revalidates that
the message belongs to the relationship and that the file is actually attached
to that message before downloading it with the Operator's host-owned credential.

Mattermost and Rocket.Chat share one workspace-neutral customer collaboration
protocol for messages-only output policy, edited working output, threads,
inbound and outbound files, cleanup, replay protection, steering, stop
handling, and per-channel serialization. Zulip implements the same protocol
without threads for channels configured with `empty_topic_only`. Their adapter
classes provide transport primitives and event parsing rather than separate
product behavior.

Only one operator workspace may be active in a hostd configuration. Existing
Mattermost support remains available as a migration path.

## Topic-free Zulip customer channels

When `zulip` is configured, Hostd maps each durable customer context to one
private channel named from the verified external identity, for example
`customer · Casey`. Hostd enforces Zulip's `empty_topic_only` policy so the
channel is one sequential relationship feed rather than a set of
transport-shaped topics.

The host owns three classes of Zulip identity: an administrator for
provisioning and event intake, Operator for agent-authored work, and `TINYFAT`
for inbound/outbound email ledger projection. Configured members and observers
are subscribed to every customer channel; observer messages are ignored by the
Operator ingress loop.

Customer runtimes receive only per-context capability tokens. Hostd constrains
reads, messages, edits, deletes, typing, and uploads to the bound numeric
channel, and native Zulip API keys never enter the runtime. Successful
`send_message` calls close the current working-output segment; later tool work
opens a new segment beneath the sent message so the feed remains chronological.

Each binding stores an `ambient` or `mentions-only` attention mode. Ambient is
the default; mentions-only keeps the channel readable and writable while
suppressing ordinary human posts from waking the Operator.

The standalone resident bridge can use a broader first-class mode. With no
static stream allowlist, it follows the bot's current Zulip subscriptions,
accepts newly subscribed channels without a restart, preserves normal topics,
and delivers individual or group direct messages. Optional stream allowlists
and direct-message conversation establishment retain fail-closed deployments.
An allowed principal must establish a direct conversation first; after that,
messages from every participant in that durable conversation, including another
agent, are delivered without requiring a mention. Sender bot status remains
context, not an ingress veto. The runtime evaluates the turn and uses
`yield_no_action` when no reply is useful. Native API keys and the full user
directory remain bridge-only; the resident receives scoped capabilities,
subscribed-channel metadata, message participants, and sender bot status.

## Legacy private Mattermost rooms

When `mattermost` is configured, the host deterministically provisions one
private Mattermost channel and one Operator bot account per context. The
human-visible channel name is the verified sender's exact email address. An
opaque internal Mattermost slug remains the immutable routing key because
Mattermost machine names cannot contain email punctuation. The provisioning
admin remains a human member, and the host adds that Operator plus the
configured observer. One host-owned WebSocket receives room events even while
the private Operator is asleep. Each real bot token stays in a host-only `0600`
credential file. Containers receive a context capability and use a
channel-scoped host proxy for Mattermost REST operations, so the real token
never enters the runtime.

Hostd also provisions one host-owned `TINYFAT` bot as the room's email ledger.
Every routed Gmail inbound is atomically paired with a durable notification,
and TINYFAT posts a new top-level room message with the sender, recipient,
project scope, context hash, subject, and email body. Every successful
`gmail_send` is atomically paired with a separate top-level TINYFAT message
containing the outbound sender, recipient, subject, and exact verified draft
body. Notification delivery is retried and idempotent. The host gateway
classifies TINYFAT posts as control-plane output, so they never become a
duplicate Operator inbound turn. Its token stays in the same host-only credential
directory.

On first initialization, hostd fixes the private Operator's sanitized working
output to that room. The setting remains agent-configurable afterward. An
observer can independently mark the room `mentions-only`, which suppresses ambient
evaluation while preserving explicit @mentions and live `read_thread` access.

The host URL may be a loopback tunnel. `runtimeUrl` remains accepted for
backward-compatible provisioning configuration but host-managed runtimes use
the hostd proxy. `provision-mattermost` reconciles rooms for existing contexts;
new contexts are provisioned lazily on their first wake.

## Operations

`GET /v1/status` reports queue depth, active leases, available slots, dead and
quarantined events, and context lifecycle state. `POST /v1/drain` stops new
leases while allowing active turns to finish; `POST /v1/resume` resumes the
scheduler. Both mutation routes require the configured operator token.

For rootless Podman under a system service, enable lingering for the hostd user
and point `XDG_RUNTIME_DIR` plus `DBUS_SESSION_BUS_ADDRESS` at that user's real
systemd session. Configure the target's `engine` as
`hostd/bin/podman-user-session` so each Podman command is launched by the
persistent user manager. A process started directly in the hostd system unit
cannot move its child into the user's cgroup tree, even when the user bus is
reachable. The wrapper deliberately uses `KillMode=process`; otherwise systemd
tears down Podman's rootless network helper when the detached CLI exits.

If the unit uses `ProtectHome=yes`, bind the exact runtime directory back into
the unit. Preserve any Podman runroot managed by the hostd unit with
`RuntimeDirectoryPreserve=yes` so restarting hostd does not remove state needed
by still-resident runtimes. Without the user session, Podman falls back to
`cgroupfs` and may record `--memory` without placing the container in a
distinct cgroup. Verify a live runtime's `/proc/<pid>/cgroup` and `memory.max`;
do not infer enforcement from `podman inspect` alone.

See `config.example.json` for Rocket.Chat and
`config.zulip.example.json` for the topic-free Zulip shape.
