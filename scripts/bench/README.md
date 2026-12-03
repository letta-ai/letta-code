# Shared listener benchmark

Run the driver with Node from a checkout with installed dependencies. It launches one real `letta remote` in a fresh directory under `.cache/shared-listener`. A loopback registration server assigns a `conn-…` ID. The relay accepts a paired control and stream connection, echoes the negotiated generation and answers heartbeats. The SDK talks to a loopback HTTP/SSE backend. Listener credentials, settings, cwd and tool files belong to the trial.

## Running a trial

This command runs the 100-scope Node baseline on an idle VM under both disk conditions.

```sh
bun run build
node scripts/bench/run.js --runtime node --entry "$PWD/letta.js" \
  --scenario steady-100 --scopes 100 --seed 37 --duration 720 --disk both \
  --output .cache/shared-listener/baseline-100.json
```

For an installed package, pass its absolute `letta.js` path to the same driver. Compare baseline and candidate with the same driver commit and seed. Use `--runtime bun --entry src/index.ts` for source, or `--runtime bun --entry letta.js` for packed Bun. Use `--journal` for an opted-in journal child. The driver verifies its format selector, reads the checksummed snapshot and commit-marked journal batches, and reports ticket latency and the two sequential write-and-sync durations. Set `--scopes 125` for the higher concurrency arm. A short source smoke exercises one input wave.

```sh
node scripts/bench/run.js --scopes 10 --duration 2 --seed 37
```

| Scenario | Workload or fault |
| --- | --- |
| `steady-100` | Offer one tracked input per scope every 20 s with seeded phase offsets, scoped syncs every 2 s, and four external-tool definitions per scope every 5 s. In the first wave, send a second tracked input to every tenth active scope. The oracle checks the union of consumers when inputs coalesce into one turn. Each turn streams at eight deltas/s for up to 15 s, executes a deterministic external echo and sends its result through a real approval continuation. Every fifth scope also runs built-in Grep or Glob against a fixture file. |
| `reconnect-storm` | Prime a pending terminal per scope and let the 30 s delivery claims expire before timing. Defer scoped syncs until replacement. With all new backend streams open, terminate the physical control socket (1006). On replacement, burst scoped sync and input redelivery together. Verify the primed terminal keys arrive on the new generation. |
| `slow-consumer` | Withhold downstream consumption and terminal ACKs for scope zero while streaming up to 2,000 8 KiB chunks/s into that scope with SSE backpressure. Pace reads from the shared stream at 4 MiB/s while the relay continues to pong. Track withheld frames/bytes, socket read pauses, healthy replies and unexpected transport closes. Release the held ACKs during drain. |
| `no-io-floor` | Run the same runtime, main-thread histogram, 20 ms loopback probes and disk writer settings with an idle child and no listener store. |
| `crash-recovery` | Redeliver each live input to a second required consumer. After the first ACK appears on disk, force-kill the listener and restart it on the same config and server URL. Redeliver the stable inputs, ACK the replay and sync every retired scope. After the sync replies, request a uniquely identified teleport per idle scope. Its `teleport_ready` reply passes through the same control queue as `turn_finished`. Any retired terminal observed through these markers or during teardown fails the trial. Allow at least 65 s of drain for claim expiry. |

On attachment and after reconnect, the listener must report the expected agent, conversation and registered `conn-…` ID for every scope on that socket generation. The first input wave stays open until the backend sees all requested conversations at once and the driver reads each turn record from the server URL's namespace on disk. The record must match the agent, conversation, run ID and stable key in the `input` domain. The JSON includes the matched wire and disk identities in `durableScopes`. A missing match fails the trial.

`--barrier` sets the overlap timeout in seconds (default 30). `--duration` sets the offer window. `--drain` bounds outstanding work after the window (default 90 s). `--single` exercises the single-socket protocol. `--input-bytes 22020096` gives the first tracked input of scope zero a 21 MiB payload.

`--disk contended` physically writes 512 MiB of scratch space on the listener's filesystem before sampling. A background writer issues seeded 4 KiB random writes at up to 100 IOPS, queue depth one, with fdatasync every eighth write. `--writers N` divides the space and rate among N writers. The JSON records the actual filesystem, writes and flushes. Run the floor with the same disk profile and seed.

## Reading results

The summary goes to stderr. JSON goes to stdout or the specified output file, with one result per disk profile. Each operation retains its scheduled time, send time and first matching wire reply on the driver's monotonic clock. `tool` measures from scheduled backend approval to the external call on the wire. `toolProgress` measures from scheduled external result to `client_tool_end`. The independent control probe offers on absolute 20 ms deadlines even with replies outstanding. The gap includes both ends of the observation interval. The main-thread native delay histogram covers load and drain. Node also reports consecutive 10 s histograms. Bun reports cumulative samples at those boundaries because its native histograms share a reset. A failed barrier stops further offers and allows ten seconds for a final probe. If an unresponsive listener times out, `partialLoopMs` retains its last reported cumulative histogram and covered duration. Only complete histograms qualify for timing gates.

The observer retains offers, positive admissions, backend OTIDs, actual tool attempts, terminal keys, generations and consumer ACKs across listener death. Repeated terminal delivery with the same key is expected until all consumers ACK. For a tool that yields a background task ID, the driver verifies its completed output in the trial scratchpad and records the receipt and verification times in `backgroundTools`. Missing receipts, incorrect tool results, duplicate effects, incomplete concurrency, healthy turn failures and unexpected connection closures fail the command. Probe losses during the injected outage remain visible in the counts. Timing targets are recorded independently so the same driver can collect a slow baseline.

Add `--strace` on Linux for a separate diagnostic run. The driver traces the launched listener and follows thread creation, grouping measured fsync/fdatasync calls by main TID, listener worker TIDs and descendant processes. Timing runs should use the ordinary untraced invocation.

## Runtime I/O ratchet

`bun run check:sync-io` follows first-party runtime imports from the listener entrypoints and audited tool, agent, cron, sandbox, LSP and helper modules. The scan uses the checkout's TypeScript resolution rules for imports, re-exports, literal dynamic imports and CommonJS loaders. Explicit type-only imports and exports add no runtime edges.

The check recognizes synchronous filesystem, child-process and zlib calls, `Atomics.wait`, Bun's synchronous spawn and sleep, and synchronous cross-spawn and Execa helpers, including aliases. It also flags passing a resolved sync function as an argument, such as `paths.filter(existsSync)`. Allowances in `scripts/sync-io-baseline.json` match a file, enclosing function, resolved API and printed arguments. Callback allowances identify the receiving call and argument position. Each allowance covers one site. Removing a site reports its obsolete allowance. Remove that entry in the same change. `node scripts/check-sync-io.js --print-baseline` prints the current inventory for comparison.
