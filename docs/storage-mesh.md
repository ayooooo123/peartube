# Account Storage Mesh

Proposal for review, not current behavior. A linked device gets access, not an instruction to copy the library. Count storage by physical allocation once, durability by independent retained copies of an immutable file, and placement by desired copies. Never infer one from another.

## Roles and local authority

- `bounded`: default on phones and on unknown hosts. Start at 8 GiB total on mobile. No placement work. Keep explicitly selected files; allow temporary playback and imports within budget.
- `shard`: opt in to keep assigned files within a finite local budget. Start with zero contribution until the owner sets a budget and a placement weight.
- `archive`: relay or NAS. Same finite admission rules. May opt into a full collection (mandatory placement before weighted selection, counts toward R). Show shortfall rather than silently dropping files. Archive alone does not mean complete.

A phone stays bounded. Only local settings can raise a limit or enable contribution. Each host sets total bytes B, a media allowance M <= B and a free-space floor F (mobile 1 GiB). Default M on mobile is 5 GiB. Never accept negative, unlimited or missing caps as permission. A smaller cap, role change or unlink starts drain: stop admitting, repair elsewhere first, show overage until resolved. Never evict protected bytes to make a budget look correct.

## Private account wire v1

Baseline JS 58a4d69: `src/account-sync.js` reserves `device:<64hex>` and rejects suffixes. Native 0bfee17 `src/node/account.rs` collects the entire suffix as a device ID. Preserve that namespace. Add only these logical slots to the existing encrypted account store, not channel ops:

| Key | Required value fields, in emission order |
| --- | --- |
| `mesh:v1:<id>:config` | `v,id,epoch,seq,role,total,media,weight,domain,autoOffload` |
| `mesh:v1:<id>:manifest` | `v,id,epoch,seq,configSeq,lastSeenAt,used,reserved,retained,count,index,root` |

`id` is the admitted account writer public key, not a label. Trim outer ASCII whitespace, lowercase ASCII and match exactly `^mesh:v1:[0-9a-f]{64}:(config|manifest)$`. Reject malformed reserved keys, extra separators and non-ASCII; leave future versions opaque. In P1 add `spec/account-canon-vectors.json` (new on this JS baseline): both readers must map uppercase and padded valid keys to the same slot, reject 63 digits, an extra suffix and `device:<id>:manifest`, and preserve legacy `device:<id>`.

Use compact UTF-8 JSON, max 1024 bytes per plaintext value. Reject duplicate or unexpected fields, wrong types and overflow. `v` = 1, weight integer 0..64 (0 disables assignments), autoOffload boolean, role as above. All byte counts, counts, sequences and Unix millisecond times are unsigned u64 decimal strings without leading zeros except `0`. Use BigInt/u64, not doubles. IDs, epoch (random per enrollment), domain (shared by aliases on one storage host), index (private inventory core key) and root are lowercase 64 hex. Treat unknown independence as one domain. Require enrollment binding for domain and epoch; never trust a new self-asserted domain to create redundancy.

Bind decrypted values to authenticated originating writers, not merely possession of the account key. Require a writer signature over ASCII `mesh1:` + canonical key + NUL + compact ordered value, carried separately as 64 bytes in the encrypted envelope. Validate outside blind apply. Only current admitted writers count. Reject replay per slot and epoch; equal sequence with unequal bytes, missing matching config, rollback or membership uncertainty invalidates evidence until resync. Keep high-water marks across restart. Revoke before re-enrollment; old epochs cannot revive. Ignore unknown records on old clients; test mixed-version reads before enabling publication. No time, network or deletion in apply.

Publish on material changes, coalesce to at most once per minute, refresh while online every 15 minutes. Two current slots per device are not a bound on append history: 96 refreshes/day/device before changes. Budget writer logs, views and rebuilds; checkpoint and rotate with authenticated continuity before limits or pause sync. Never append per-file heartbeats.

Keep file evidence in the device's encrypted single-writer sorted index. Key = SHA-256 of raw content digest (32 bytes) followed by size (u64 big-endian). Require a validated digest and positive size; no filename matching. Value identifies local core key, fork, block offset/count, byte offset/length, verification time and retention generation. Bind the manifest root to an immutable snapshot (signed core tree hash at length `count` for one sorted record per block). Build snapshots off phone for large collections; publish only after flush. Fetch one proved record by binary search against that root, not the entire inventory. Cap responses at 64 KiB including proof; fail closed on missing proof. Never publish keys or lists to public peers. A snapshot is a hint, not a promise to retain.

## Copy evidence and local release

Under the file gate, validate the announced extent against the signed fork and length. Require every local verified bit in [offset, offset + count), no holes, no fetching during verification. Read and verify exact byte length and digest, recheck fork and generation after flush, then persist a retention pin. A prefix length, progress percentage, `kept`, cache hit, pending download or two titles sharing a file cannot prove two copies. Invalidate before clear, truncate, corruption, replacement or pin removal. Count once per independent domain. This assumes honest linked engines; a signed claim cannot prove remote disk health.

Use the older of signed lastSeenAt and local receipt time. Expire after 24 h; reject clock skew into the future over 5 min, unknown clock and verification older than 24 h unless renewed by a local integrity check with unchanged protected extent. A heartbeat alone cannot renew verification. Display **Only copy (1x)** for one verified domain, **Backed up (2x+ verified)** for two or more, **Unverified/stale** for none. Show stale peers separately; one known copy does not exclude unknown ones. Recompute on expiry and revocation.

1. Keep pins locally after admission. Offload targets one physical file, never a library delete. Resolve all references under the announce gate from #924. Reject shared unticked references, active readers, pending writes, incomplete scans and queued announces. Do not call bulk `removeSavedMedia` for a single item.
2. Require two fresh verified domains including this device before normal release. Obtain a live authenticated retain acknowledgement from a different domain for this file, epoch, generation and one-use random request ID within 30 seconds on a monotonic clock. Receiver rechecks evidence and commits a durable hold before replying. Serialize hold and release under the same local gate; refuse a hold while releasing and refuse release while held. Never wait on network with the gate locked. Resolve simultaneous attempts by aborting both and retrying with jitter.
3. Reacquire gate, revalidate membership, evidence, nonce, hold and references. Journal intent and withdraw local availability before using the scoped `releaseOwned` path (#924 `releaseOwnedLocked`), not channel deletes. Persist outcome and reconcile actual freed space. On lost reply or crash keep remote holds; recover by request ID and reconcile local bits before advertising. Holds survive timeout and restart; lift only by explicit handoff to another verified holder or explicit loss override. A timeout is never permission to clear.
4. Automatic release is off by default. When enabled on bounded devices, queue unpinned owned imports after a fresh shard/archive acknowledgement. Never auto-release Keep, active, unknown or stale files. With one remote survivor show **Only copy** afterward and enqueue repair if below R. For contributor moves require R surviving placements. Apply the same gate to bulk removals and background eviction of retained content, including legacy paths; do not enable mesh retention on engines that can bypass it.
5. Below two or without a live survivor, block by default. Manual single-file override only: show affected titles, bytes and last verification, then require a separate explicit confirmation of possible permanent loss. Bind both steps to generation; restart on change. Never bypass active use, shared references or outstanding holds owed to others. No batch or automatic override.

## Synthetic scale audit and mobile limits

JS `src/node/catalog.js` scans view ranges and builds maps; `channel.js` and `sources-open.js` open Autobees. Paging rendered rows alone cannot bound local writer history, indexes or replay. `meta-helpers.js` has open-ended downloads behind source/global seed flags. `meta-tombstones.js` worklet base limits are 2,000 cards by count, 1,000 details / 32 MiB and 64 MiB art, rising in full seed mode. `external/embedded-torrent.js` passes a separate cache limit. `providers/staging.js` distinguishes owned imports from user files. #924 `store-registry.js` classifies stores and clear policy, not write admission. #933 Saved Here is local accounting, not remote evidence.

Synthetic payload model, not disk measurements. Hold media at 100,000,000,000,000 bytes. Multiply each row width by N for one complete pass with no duplicates, compression, tree overhead or history. Use one card, detail and image per item to stress distinct keys. These are potential full footprints, not a claim that existing caches mirror them.

| Payload | Bytes/item | 100,000 items (MB) | 1,000,000 items (MB) | Proposed mobile maximum (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Catalog view | 1024 | 102.4 | 1024 | 256 |
| `meta:*` shards | 4096 | 409.6 | 4096 | 128 |
| `meta-card-cache` | 2048 | 204.8 | 2048 | 16 |
| `meta-detail-cache` | 8192 | 819.2 | 8192 | 32 |
| `art-cache` | 65536 | 6553.6 | 65536 | 64 |
| Inventory records | 192 | 19.2 | 192 | 16 |

Use decimal MB for the model and binary MiB for policy. Keep base count limits too. At either scale one average import occupies 1,000 or 100 MB respectively. Torrent plus staging plus final copy can temporarily cost three times that. Without admission, concurrent jobs scale with bytes in flight, not catalog rows. Never reserve from an average.

Additional maxima in MiB: torrent-cache 512, managed staging 1024, media including playback 5120, everything else 1024 (account, indexes, logs, journals, scratch, unknown and compaction). Sum including table: 8192. At smaller B use min(class maximum, remaining global budget); no class entitlement. Count external app-managed copies too, not unrelated user originals. Display decimal units from exact bytes.

- Before any write atomically reserve worst-case incremental allocation across classes, including filesystem rounding, WAL, temp copies and compaction. Require allocated + outstanding + delta <= B, each class within limit and free minus outstanding minus delta >= F. Persist reservations across jobs and crashes. Reconcile from filesystem allocation before resuming; count shared blocks once and unreclaimed database space until physically freed. Evict idle replaceable cache first, never keys, owned originals or active jobs. Pause unknown-size writes unless bounded chunks fit. If a backend cannot bound amplification, require an enforced quota or disable that writer. A periodic scan is not a hard cap.
- Never honor full-seed flags on phones, including restore and reconnect. Read only requested ranges. Use authenticated, version-pinned catalog pages (max 100 rows, 256 KiB/page, two requests in flight), point reads for details and lazy art. Do not open a growing full Autobee replica for remote browsing. Serve proved pages from a contributor checkpoint with a bounded local overlay for edits; reject mixed roots, show offline gaps, pause if no compatible source. Bound local writer replay too. Never discard sole writable history. If checkpoint support is absent, stop at budget rather than silently mirror.
- P2 acceptance: generate both N values with the stated widths, browse through eviction, reconnect with seed flags on, import concurrently, interrupt during compaction and restart. Record peak allocated plus reserved per class and total, downloaded ranges and denied writes in both engines. Reject any overshoot, unsolicited full download or lost protected file. Include a control that exceeds the cap by one byte. This model does not measure RocksDB amplification or prove runtime enforcement.

## Placement and repair

Default R = 2 independent contributor domains, configurable 1..8 per library. Bounded copies count for health but never satisfy placement. Pin a common signed policy revision with R, full-archive set and sorted admitted device/config revisions. Weight is a stable integer share of provisioned capacity, not instantaneous free space. Change it explicitly with capacity. No global renormalization.

For each eligible device with weight w, take the unsigned lexicographic maximum of SHA-256 over ASCII `mesh1` || raw file ID (32 bytes) || raw device ID (32 bytes) || one byte ticket i, 0 <= i < w. Sort descending by score, then ascending raw device ID. Take mandatory archives first, then ranked distinct domains until R; retain all mandatory placements even above R. No floats or revision in the hash. For a zero file ID, repeated byte 01 device weight 1 scores `3e051a61…`; repeated byte 02 weight 2 scores `6e28dffa…` (ticket 0 wins). Order 02, 01. Adding tickets only improves that device's rank; removal leaves other pairwise ranks unchanged. Capacity failures can cause extra movement.

Walk the same ranking on rejection, reserve actual bytes at the destination and record fallback separately from desired placement. Never count reservations as copies. Deduplicate persistent repair by library, file and policy revision; prioritize one surviving source, then largest deficit, then file ID. Zero sources means alert and rediscover, not successful repair. Use one transfer per destination initially, retry with exponential delay from 30 s to 1 h plus jitter. Reconcile on membership, stale evidence, cap changes and reconnect. Copy, verify, retain, then drain old placements. Cancel obsolete intents without deleting data. Report insufficient domains or capacity, never lower R implicitly.

## UI and delivery gates

Expose engine snapshots with revision, decimal byte strings and reason codes. Android, Desktop and Web use the same decisions. This Device shows used/B, reserved separately, and non-overlapping segments for saved media, downloads, caches, catalog/account and other, mapped once from #924. Account Mesh shows per-device role, limit, used, retained contribution, freshness and drain state. Show distinct library bytes, verified coverage, stale/unknown, below-target count and repair progress with snapshot time. Do not sum replicas as library size. Per title show Saved Here separately from durability, Keep, Offload, projected survivors and disabled reason. Submit file ID plus revision; engine rechecks. Unsupported engines show unavailable, not zero.

1. **P1:** Wait for Main PM clearance after #924, #933 and native #135. Coordinate #925 and #919 before overlapping work. Add canonical vectors, manifests, authenticated retain and scoped release in both engines. Gate on mixed versions, holes, stale or revoked writers, alias domains, simultaneous releases, crash recovery, untouched channel history and a synthetic phone-to-archive import. No real library migration by default.
2. **P2:** Enforce one allocator, bounded replay and sparse catalog/meta reads. Pass both scale cases above before claiming a hard phone cap. Until then do not enable automatic large-library enrollment.
3. **P3:** Add policy, weighted placement, repair and Account Mesh health. Compare full rankings across engines for ties, weight changes, joins, removals and exhausted capacity. Verify no unrelated movement without capacity pressure and no premature drain.

For each phase pin matching JS_REF in native, record behavior and gaps in `PARITY.md`, run shared fixtures through JS and Rust, then update `native.lock` through the normal pairing flow and run `python3 sync-native.py check --strict` against the matched pair. A pending pin is not evidence of parity. Keep new actions disabled on mismatch. Rollback stops new assignments and releases, preserves holds and data, and leaves legacy device records readable.
