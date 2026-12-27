# Release evidence tools

Two validators for the files under `delivery/`. They need Node 24 and nothing else.

**They check format, hashes and identity. A zero exit does not prove that any test passed**,
that a reviewer was independent, or that the release is ready.

Exit codes: `0` valid, `1` invalid (every problem is printed), `2` wrong usage.
The schemas in `schemas/` are the ones the tools enforce. Extra fields are allowed and ignored.

## check-report

```sh
node delivery/tools/check-report.mjs REPORT.json [FROZEN.json]
```

| `kind` | Identity in `evidence` | Extra top-level fields |
| --- | --- | --- |
| `integration`, `repair` | `productTree` (no `commit` or `tree`) | |
| `offline`, `pg16`, `pg17`, `pg18` | `commit`, `tree` | |
| `review` | `commit`, `tree` | `independent`, `nonAuthorship`, `findings` |
| `report` | `commit`, `tree` | `ready`, `gaps` |

With `FROZEN.json`, the identity must match it: `commit` and `tree`, or `productTree` against its `tree`.
Without it, identity is not compared, and the output says so. It does not check the artifacts themselves.

```json
{
  "kind": "review",
  "evidence": {
    "commit": "<40 hex>",
    "tree": "<40 hex>",
    "status": "fail",
    "commands": [{ "command": "npm run check", "exitCode": 1 }],
    "totals": 10, "passes": 8, "failures": 1, "skips": 1,
    "errors": ["test/example.test.mjs:12 failed: <message>"],
    "limits": ["PostgreSQL was not run"]
  },
  "independent": true,
  "nonAuthorship": "I wrote no part of this commit.",
  "findings": [{
    "severity": "high",
    "locations": ["src/example.ts:40"],
    "impact": "<what goes wrong, and for whom>",
    "reproduction": "<steps or command>"
  }]
}
```

Failures, runs that did not happen and `independent: false` are all valid. A report is refused only when
it is malformed or contradicts itself:

- `status` describes the commands run for the report. It is not a review verdict: a reviewer who ran nothing uses `not-run`.
- `not-run`: all four counts are `null`, and `errors` or `limits` gives the reason.
- `pass` and `fail`: counts are numbers, `totals = passes + failures + skips`, and `commands` is not empty.
  Count cancelled tests as failures and todo tests as skips. If a run broke before any test, use `fail` with zeros.
- `pass`: at least one passing test, no failures, no `errors`. A command that did not exit 0 needs a `note`.
- `fail`: a failure, an entry in `errors`, or a command that did not exit 0.
- `ready: true` needs status `pass`. `ready: false` needs at least one gap.
- `severity` is `critical`, `high`, `medium`, `low` or `info`. `findings` may be empty.

`productTree` is the git tree of the base plus the product overlay. In a base checkout with the overlay
copied in (never `delivery/` or `artifacts/`), stage the overlay and run `git write-tree`.

## verify-release

```sh
node delivery/tools/verify-release.mjs [FROZEN.json]   # default: delivery/FROZEN.json
```

```json
{
  "commit": "<40 hex>",
  "parent": "041155b02966ef9fd45548c729a893211d680340",
  "tree": "<40 hex>",
  "artifacts": [
    { "path": "tessera-job-6.bundle", "size": 12345, "sha256": "<64 hex>" },
    { "path": "tessera-job-6.patch", "size": 12345, "sha256": "<64 hex>" }
  ]
}
```

Paths here and in `SHA256SUMS` are relative to the directory of `FROZEN.json`, so
`cd delivery && sha256sum -c SHA256SUMS` also works. To make the files, in the product repository
(`$OUT` is the `delivery` directory):

```sh
git bundle create "$OUT/tessera-job-6.bundle" 041155b02966ef9fd45548c729a893211d680340..BRANCH
git format-patch -1 --stdout --binary --full-index BRANCH > "$OUT/tessera-job-6.patch"
# write $OUT/FROZEN.json, then:
cd "$OUT" && sha256sum tessera-job-6.bundle tessera-job-6.patch FROZEN.json > SHA256SUMS
```

It checks that:

- each artifact exists with the stated size and SHA-256, and together they are below 8 MiB;
- `SHA256SUMS` lists every artifact, and every file it lists matches;
- the bundle's only prerequisite is the base, every ref is the frozen commit, and the pack checksum holds;
- the bundle holds one commit, with the stated tree, the base as only parent, and no attribution trailer;
- the patch is one mail patch naming that commit, touches nothing in `delivery/` or `artifacts/`, and
  carries every blob that can be read from the bundle.

It uses neither git nor the base, so it cannot read objects the bundle stores as deltas against the base
(it prints how many) or detect extra changes in the patch. The release worker must still, in a fresh
base clone, fetch the bundle, apply the patch and confirm that both give the frozen tree.
