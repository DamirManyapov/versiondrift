# ADR-0008: MCP server over the feed, for agents that plan upgrades

Status: accepted · 2026-12-13

## Context
Infrastructure upgrades are increasingly planned by coding agents (an Ansible repository per customer: plan first,
apply at night). At the plan step the agent needs four answers per product: the newest release in my track, whether
my branch is end-of-life, what breaks between my version and the target, and which advisories the upgrade closes.
Today it gets them by browsing vendor sites on every run: slow, costly in tokens, and different each time. The feed
already holds all four answers; what is missing is a way to ask that an agent understands without reading the feed
format docs.

Options considered:
- **Document the feed and let agents fetch the JSON**: no new code, but a product file is 300–550 KB and the agent
  would have to reimplement version comparison and the status rules (docs/05). Rejected as the main path; the feed
  stays public and documented anyway.
- **A REST API on the site**: the same work as an MCP server, without tool descriptions the agent can discover.
  Rejected; the MCP tools are thin enough that a REST façade can be added over the same functions if asked for.
- **An MCP server**, remote and local, sharing one implementation. Chosen.

## Decision
1. **One package, `apps/mcp`, two transports.** The tools are pure functions over a `FeedClient` and
   `packages/core`; nothing in them knows how they are served.
   - **Remote**: a Cloudflare Worker at `mcp.versiondrift.dev` (Streamable HTTP, stateless, no sessions, no
     authentication). An agent adds one URL. Built first.
   - **Local**: `npx @versiondrift/mcp` over stdio. It downloads the feed, verifies the signature (`packages/feed`)
     and answers on the user's machine; `--feed <url|dir>` points it at a self-hosted mirror or an offline package.
2. **Read-only, four tools**, named for what an upgrade plan asks:

   | Tool | Answer |
   |---|---|
   | `find_product(query)` | module ids by name or alias, or "not tracked" with the link to request a module |
   | `check_stack(items: [{product, version}])` | per item: status, track, newest release in the track, releases behind, EOL date, advisory counts and the worst one; at most 25 items a call |
   | `get_changes(product, from, to?, only?)` | change items between two versions, security and breaking first, capped, each release with its notes link; `to` defaults to the newest in the track |
   | `get_advisories(product, version)` | advisories affecting the version: id, severity, CVSS, KEV, fixed-in, link |

   Every answer names the product's `lastSuccessAt` and says `stale` when the data is old, carries `classifiedBy`
   on classified items (principle 6), and links to the original notes instead of copying them (principle 5).
   An unknown product or version is an answer ("not tracked", "version not in the feed, nearest known: …"), never
   an error the agent has to guess around.
3. **Small answers.** Output is compact JSON with fixed caps (items per release, releases per answer) and a
   `truncated` flag with the page to read for the rest (`/p/:id/:a...:b`). The server is there to save the agent's
   context, not to move the feed into it.
4. **Privacy (amends the reading of ADR-0004).** The remote server receives `product + version` pairs in tool
   arguments. That is the same data an account stores, and never hostnames, addresses or labels: the tools have no
   such parameters. The Worker keeps no request bodies: no logging of arguments, no analytics on them, no storage.
   The docs say this next to the install line and name the local transport as the choice for anyone who does not
   want versions to leave the machine.
5. **Stay inside the free plan** (limits as documented by Cloudflare on 2026-12-13: Workers Free 100 000 requests a
   day, 10 ms CPU and 50 subrequests per request; R2 egress free; one rate limiting rule, by IP, 10 s window).
   - `check_stack` reads the precomputed `status/<id>.json` tables (feed 1.5), not product files; a version that
     is not in the table falls back to `computeStatus` over the product file. The 25-item cap keeps a call under
     the subrequest limit.
   - Feed files are fetched through `feed.versiondrift.dev` and held in the Cache API by their content hash, so a
     repeated question costs no R2 operation and little CPU.
   - The MCP route gets the zone's rate limiting rule. When the daily quota runs out the route fails closed
     (error 1027) until midnight UTC; nothing is billed.
   - The MCP Worker is a separate Worker from the site, on its own hostname. Whether the two share the account's
     daily request quota is to be confirmed in S9-T1; if they do, the rate limit is what protects the site.
6. **The feed is not changed for this.** If measurements in S9-T1 show the 10 ms CPU limit is hit on the largest
   products, the fix is an additive feed file (a per-product summary, `formatVersion` minor bump), not a database.

## Consequences
+ An upgrade plan costs a handful of tool calls instead of a browsing session, and gives the same answer every run.
+ A second client of `packages/core` and the status tables besides the web app and the Zabbix template: the same
  verdicts everywhere.
+ A new way in for users: an agent that answers "not tracked" with a module-request link feeds the catalog.
− The value is bounded by module coverage; products outside the catalog still send the agent to the vendor's site.
− A public, unauthenticated endpoint can be hammered. The rate limit and the fail-closed quota bound the damage to
  "MCP is down until midnight UTC"; an API key tier is the next step only if that happens in practice.
− One more deployable (Worker) and one more published package (npm) to release and keep in step with the feed's
  `formatVersion`.
