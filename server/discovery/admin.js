// Operator CLI for the shared registry. Never run against production without
// recorded source permission (reference/phase0/access-decision.md).
//   node server/discovery/admin.js add-company <name> <domain> [sizeMin sizeMax sourceUrl asOf]
//   node server/discovery/admin.js add-source <domain> <platform> <boardId>
//     platform: greenhouse | lever | ashby | smartrecruiters | workable
//   node server/discovery/admin.js leads                      (pending review queue)
//   node server/discovery/admin.js promote <platform> <boardId> <name> <domain>
//   node server/discovery/admin.js reject <platform> <boardId>
//   node server/discovery/admin.js backfill-leads   (one-time scan of stored links)
//   node server/discovery/admin.js import-simplify  (board leads from Simplify's public lists)
//   node server/discovery/admin.js collect-simplify [max] ["role, role"]
//     start collecting boards whose Simplify listings match approved profiles' roles
//   node server/discovery/admin.js find-boards [max] [crawl-id]
//     start collecting job boards found in the latest Common Crawl index
//   node server/discovery/admin.js promote-file <file.csv> [--approve]
//     rows: platform,boardId,name,domain  (--approve also records permission and enables)
//   node server/discovery/admin.js approve <platform> <boardId>   (records permission + enables)
//   node server/discovery/admin.js run         (needs DISCOVERY_COLLECTION_ENABLED=true)
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createStore } from "../store.js";
import { upsertCompany, upsertSource, setSourcePolicy } from "./registry.js";
import { ingestDue, collectionEnabled } from "./ingest.js";
import { createHttpFetcher, createRateLimiter } from "./connectors.js";
import { processAlerts } from "./alerts.js";
import { processDigests } from "./digests.js";
import { canonicalDomain } from "./normalize.js";
import {
  listLeads,
  promoteLead,
  rejectLead,
  backfillLeads,
  importSimplifyLists,
  promoteLeadsCsv,
  collectSimplifyBoards,
  findCommonCrawlBoards,
  profileKeywords,
} from "./leads.js";
const [command, ...args] = process.argv.slice(2);
const path =
  process.env.DATABASE_URL ||
  resolve(process.env.DATABASE_PATH || "data/offerly.sqlite");
const store = await createStore(path);
try {
  if (command === "add-company") {
    const [name, domain, min, max, sizeSourceUrl, sizeAsOf] = args;
    const id = await upsertCompany(store, {
      name,
      domain,
      sizeMin: min ? Number(min) : null,
      sizeMax: max ? Number(max) : null,
      sizeSourceUrl: sizeSourceUrl || "",
      sizeAsOf: sizeAsOf || "",
    });
    console.log(id);
  } else if (command === "add-source") {
    const [domain, platform, boardId] = args;
    const company = await store.db
      .prepare("SELECT id FROM discovery_companies WHERE canonical_domain=?")
      .get(canonicalDomain(domain));
    if (!company) throw new Error("Add the company first");
    console.log(
      await upsertSource(store, { companyId: company.id, platform, boardId }),
    );
  } else if (command === "leads") {
    for (const l of await listLeads(store))
      console.log(
        [l.platform, l.board_id, l.url, l.origin, `seen ${l.seen_count}x`].join(
          "\t",
        ),
      );
  } else if (command === "promote") {
    const [platform, boardId, name, domain] = args;
    console.log(await promoteLead(store, { platform, boardId, name, domain }));
  } else if (command === "collect-simplify") {
    const [max, match] = args;
    const keywords = match
      ? match
          .split(",")
          .map((k) => k.trim().toLowerCase())
          .filter(Boolean)
      : await profileKeywords(store);
    console.log("roles:", keywords.join(", ") || "(none)");
    console.log(
      JSON.stringify(
        await collectSimplifyBoards(store, {
          keywords,
          maxNew: max ? Number(max) : 50,
        }),
      ),
    );
  } else if (command === "find-boards") {
    const [max, crawl] = args;
    console.log(
      JSON.stringify(
        await findCommonCrawlBoards(store, {
          maxNew: max ? Number(max) : 1000,
          crawl: crawl || "",
          log: (line) => console.error(line),
        }),
      ),
    );
  } else if (command === "promote-file") {
    const [file, flag] = args;
    const results = await promoteLeadsCsv(store, readFileSync(file, "utf8"), {
      approve: flag === "--approve",
    });
    for (const r of results)
      console.log(
        [r.ok ? "ok" : "FAILED", r.platform, r.boardId, r.error || ""].join(
          "\t",
        ),
      );
    if (results.some((r) => !r.ok)) process.exitCode = 1;
  } else if (command === "import-simplify") {
    console.log(JSON.stringify(await importSimplifyLists(store)));
  } else if (command === "backfill-leads") {
    console.log(JSON.stringify(await backfillLeads(store)));
  } else if (command === "reject") {
    const [platform, boardId] = args;
    await rejectLead(store, platform, boardId);
    console.log("rejected");
  } else if (command === "approve") {
    const [platform, boardId] = args;
    const source = await store.db
      .prepare(
        "SELECT id FROM discovery_sources WHERE platform=? AND board_id=?",
      )
      .get(platform, boardId);
    if (!source) throw new Error("Unknown source");
    await setSourcePolicy(store, source.id, {
      permission: "confirmed",
      enabled: true,
    });
    console.log("approved", source.id);
  } else if (command === "run") {
    if (!collectionEnabled())
      throw new Error("Set DISCOVERY_COLLECTION_ENABLED=true to collect");
    const results = await ingestDue(store, {
      fetcher: createHttpFetcher(),
      limiter: createRateLimiter({ minIntervalMs: 2000 }),
    });
    console.log(JSON.stringify(results));
    console.log(JSON.stringify(await processAlerts(store)));
    console.log(JSON.stringify(await processDigests(store)));
  } else {
    console.error("Unknown command");
    process.exitCode = 1;
  }
} finally {
  await store.db.close();
}
