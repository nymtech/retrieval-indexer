# Fix a failing MCP check

Use this guide when the `mcp-checks` workflow fails: the issue "MCP checks failing" opens or gets a comment, a Zulip direct message arrives, or the `check` job of a pull request is red. Most fixes are in a producer repository (`nymtech/nym` or `nymtech/nym-vpn-client`), not in this one.

## Find the failing checks

1. Open the run from the issue, the Zulip message or the pull request. The run summary lists each check that failed or gave a note, and the chunk count of each shard and root.
2. Or print only the failures:

   ```sh
   gh run view <run id> -R nymtech/retrieval-indexer --log-failed | grep -A2 'FAIL'
   ```

Each result has a source, a group, a label and a detail line. The source is the `name` of the probe file (for example `nym-retrieval`), the URL of a probe file that did not load, `server` for the transport checks, or `store` when the runner cannot connect to the store.

Each run reads the producers' probe files at `NYM_PROBES_REF` and `VPN_PROBES_REF` (default `develop`). So a red `check` job on a pull request can come from a producer, not from the pull request. Compare it with the last scheduled run on `main`:

```sh
gh run list -R nymtech/retrieval-indexer --workflow mcp-checks.yml --branch main --event schedule --limit 3
```

If the same checks fail there, fix the producer first, then run the pull request's check again (see [After the fix](#after-the-fix)).

## Store freshness fails

| Label | Detail |
|---|---|
| `<repo>/<modality> is built from <ref>` | `built from <commit>, <ref> is at <commit> since <time>` |

The shard was written from another commit than the one it tracks. The tracked commit is more than 2 hours old: for a branch, by its committer date; for a release, by its publish time.

Find the producer's store runs:

```sh
gh run list -R nymtech/<producer> --workflow cd-retrieval-store.yml --limit 5
```

| What the runs show | Cause | Fix |
|---|---|---|
| No run for the new release | A release event runs the workflow file as it is at the tagged commit. The tagged commit does not have the file, so no write started | Dispatch a write from `develop` |
| A failed run | Read which step failed. The index build or the write failed, or the write refused to remove more than 20% of the shard's rows. If only the last step ("Check that production serves the shards") failed, the write worked: read its probe failures in the sections below | Fix the cause and run the job again. For an intended large removal, dispatch with `-f allow_shrink=true` |
| A run with the notice "does not write the store" | The run was for a commit that was no longer the newest release or the branch head | Wait for the newer run. If there is none, dispatch one |
| Runs whose jobs are all skipped | The repository variable `RETRIEVAL_STORE_ENABLED` is not `1` | Set it in the producer's Actions settings, then dispatch |
| A nym code dispatch that fails with "is not a nym-binaries-v* release" | Another release series of `nymtech/nym`, such as `nym-wallet-v*`, is GitHub's latest release. Freshness then compares `nym/code` with that tag too | Mark the newest `nym-binaries-v*` release as latest, then dispatch |

The dispatch commands:

```sh
# nym: the code shard, from the newest nym-binaries-v* release
gh workflow run cd-retrieval-store.yml -R nymtech/nym --ref develop -f shard=code

# nym: the docs and nym-ts code shards, from the head of develop
gh workflow run cd-retrieval-store.yml -R nymtech/nym --ref develop -f shard=docs
gh workflow run cd-retrieval-store.yml -R nymtech/nym --ref develop -f shard=code-ts

# nym-vpn-client: both shards, from the newest nym-vpn-v* release
gh workflow run cd-retrieval-store.yml -R nymtech/nym-vpn-client --ref develop
```

A push that fast-forwards a branch to older commits keeps their committer dates. Its shard can then fail freshness before its write ends. If the store run for that head is still running, wait for it.

Two other freshness labels:

| Label | Detail | Fix |
|---|---|---|
| `look up the commit <shard> tracks` | `GitHub <path>: HTTP <status>` | 403: the GitHub API rate limit; run the checks again later. 404: the producer has no published release, or the `github` value in the probe file's `store` block is wrong |
| `<shard> has a tracked commit` | `the store block's "tracks" names no <modality> value` | Add a `tracks` value for that modality to the producer's probe file |

## Store coverage fails

| Label | Detail | Cause | Fix |
|---|---|---|---|
| `<shard> <root>: 0 chunks` | `a declared root with no chunks` | The probe file declares a root that the shard does not hold yet. A shard that tracks releases holds a new root only after the first release that contains it | Dispatch the write if the root is on the tracked commit. Otherwise wait for the release |
| `<shard>: 0 chunks` | none | A docs shard is empty | Dispatch the producer's docs write and read its log |
| `<shard>: every chunk is under a declared root` | `<n> chunks under no root, for example <files>` | The shard holds files under a root that the probe file no longer declares. A root was removed or moved to another shard, and the old shard was not written again. Or a release was cut from a commit with the old root list, and its write put the old roots back | Dispatch the write of the old shard from `develop`. Its roots come from the workflow's own checkout, so the write drops the old roots. If they are more than 20% of the shard, add `-f allow_shrink=true` |
| `the store holds <repo> shards` (in the freshness group) | `no shard has repo <repo>` | The producer has never written, or its `repo` key differs from the probe file's `store.repo` | Run the first write, or make the two keys the same |
| `the store holds a <repo> code shard` | `no code shard for repo <repo>` | The producer has no code shard. This also fails when the producer has no shards at all | Run the code write |

## The runner cannot read the store

| Label | Detail | Fix |
|---|---|---|
| `connect to the store` | `could not connect (<code>)`, or a parse error | `ECONNREFUSED`, `ENOTFOUND` or a timeout: the runner cannot reach the store host. If GitHub-hosted runners cannot reach it, set `vars.CHECK_RUNNER` to a runner that can. `28P01`: the password in `RETRIEVAL_STORE_READ_URL` is wrong. A parse error: the URL or `RETRIEVAL_STORE_CA_CERT` is malformed |
| `read the <repo> shards` or `count the <repo> chunks` | `the store query failed (<code>)` | The connection worked and a query failed. `42501`: the reader role is missing a grant. `57014`: the query timed out. Check the store, then run the checks again |

## The MCP server fails

| Label or detail | Cause | Fix |
|---|---|---|
| `the endpoint answers` fails, or most probes fail with `HTTP <status>`, `JSON-RPC error` or `the response is not JSON-RPC` | The MCP server is down or returns an error page | Check the nym docs deployment and its logs |
| The transport checks (406 or 405) fail | The server accepts a request that it must refuse | Fix the route in `nymtech/nym` |
| `tools/list answers` fails | The server answers but `tools/list` fails | Fix the route in `nymtech/nym` |
| `tools/list returns the <n> expected tools` | The server added, removed or renamed a tool | Update `tools` in the producer's `server.json` in the same pull request that changes the tool |
| `every tool has a description an agent can choose by`, detail `thin: <tools>` | A tool description has fewer than 20 characters | Write a longer description in the server |

## A probe fails

| Detail | Cause | Fix |
|---|---|---|
| `no hit under <repo>/<path>; links returned: ...` | A `path` probe found no file under its root | If the store checks show chunks for the root, the code changed and the query no longer ranks a file there. Change the query in the producer's probe file to a symbol that only that root defines. If the root has no chunks, see [Store coverage fails](#store-coverage-fails) |
| `wanted /<regex>/, got: ...` | The tool's text no longer matches | Run the same tool call and find the content's new name or rank. Update the probe in the producer's probe file only if the content changed on purpose |
| `matched /<regex>/: ...` | A `notMatch` probe found text that it must not find | Read the excerpt. Fix the content or the server |
| `isError is <x>, wanted <y>` | The tool gave an error where the probe expects a result, or the opposite | Run the same tool call and read its text |
| `no anchored URL in the output to round-trip` | The search result has no `https://...#...` URL | Run the same search. Fix the server if its results lost their anchors |
| `get_section did not resolve <ref>` | The first anchored URL in the search result cannot be resolved. This is the case when it is a code link (`#L<line>`), not a docs section | Change the query so that a docs section ranks first |
| `load the probe file` | The raw URL gives an error, the file is not JSON, or `NYM_PROBES_REF` or `VPN_PROBES_REF` names a ref without the file | Fix the file or its path in the producer, or fix the URL in `mcp-checks.yml` |
| `probe format version <n>, this runner reads version 1` | The probe file uses a format that this runner does not read | Change the runner in this repository, or the file's `version` in the producer |

A probe that fails because retrieval got worse shows a real problem. Fix the index or the content, not the probe.

## After the fix

If the fix was a store write, wait until the write ends. Then run the checks again. A passing run from a dispatch, the schedule or a push to `main` closes the issue and sends a Zulip message:

```sh
gh workflow run mcp-checks.yml -R nymtech/retrieval-indexer --ref main
```

For a pull request, run its failed job again:

```sh
gh run rerun <run id> -R nymtech/retrieval-indexer --failed
```
