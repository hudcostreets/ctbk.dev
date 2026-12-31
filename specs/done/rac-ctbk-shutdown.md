# Shut down ctbk's resources in the RAC AWS account

Done 2026-12-31. ctbk's live infrastructure moved to HCCS (Cloudflare + AWS `688066488567`) in September (`s3-to-r2-hccs.md`); this removes what stayed behind in the RAC account (`006196295121`), after copying anything R2 lacked.

## `www.ctbk.dev`

Was a DNS-only CNAME to RAC CloudFront `E29D9G4T1PIOFT`, fronting an S3 bucket that only redirected to the apex. Its ACM certificate couldn't renew: the validation CNAME in Cloudflare DNS was misspelled (`…ad8f58ce1` for `…adf58ce1`), and it would have expired 2027-01-23. Now the record is proxied and a zone redirect rule (`infra/__main__.py`, `manage_www_redirect`) 301s to `https://ctbk.dev`, path and query kept, under the zone's `*.ctbk.dev` edge certificate.

## Archive: `s3://ctbk` → R2 `ctbk`

| What | Objects | Size | Where in R2 |
|---|---:|---:|---|
| Data keys R2 lacked: `.dvc/` blobs no HEAD `.dvc` file references (mostly 2024–25 outputs, incl. the retired `csv` stage's), `csvs/`, `aggregated/`, `stations/` | 4,270 | ~88 GB | same keys |
| Noncurrent versions (incl. 2021–22 data later deleted: `normalized2/`, `pqts/`, `original/`, per-month root parquets) | 2,844 | 54 GB | `archive/s3-ctbk/versions/<last-modified>/<key>` |
| Current objects outside the data prefixes (old `index.html` listing, `static/`, …) or differing from R2's copy (59 `normalized/`, 14 `screenshots/`) | 85 | 2 GB | `archive/s3-ctbk/latest/<key>` |
| The 2023 site buckets `ctbk.dev`, `ctbkdev` | 230 | 0.3 GB | `archive/s3-ctbk.dev/`, `archive/s3-ctbkdev/` |

The bucket policy allows anonymous `s3:GetObject` on current objects only, so versions and the site buckets were first copied server-side into `s3://ctbk/archive/` (boto3 managed copy). Then a one-off workflow, on a temporary branch, copied anonymously from S3 to R2 with rclone on a GitHub runner:

```bash
rclone copy s3:ctbk r2:ctbk --ignore-existing --include '/.dvc/**' --include '/csvs/**' --include '/aggregated/**' --include '/stations/**'
rclone copy s3:ctbk/archive r2:ctbk/archive
rclone check …  --one-way   # both: 0 missing, 0 differing (23,257 + 3,159 files; hash-checked where both sides had an MD5, else size)
```

Every first attempt failed per file with `NotImplemented` from R2, and rclone's retry succeeded; the checks ran on the final state.

## Removed from RAC

- CloudFront `E29D9G4T1PIOFT` (`www.ctbk.dev`), `E3D5RCMACLPQMV` (`s3.ctbk.dev`, the 2023 site), their ACM certificates, and the `s3` / misspelled validation records in Cloudflare DNS
- S3 buckets `www.ctbk.dev`, `ctbk.dev`, `ctbkdev`
- Lambdas `ctbk-avail-cascade`, `ctbk-avail-cascade-v5`, `ctbk-avail-rebuild` (0 invocations in 30 days; prod's `ctbk-avail-cascade-v5` is on HCCS), their 3 disabled EventBridge rules, log groups and role
- Batch `pyrmts-engine` queue, `pyrmts-engine-spot` compute environment, jobdef, execution role, log group
- ECR `ctbk-engine`, `ctbk-avail-lambda`, `ctbk-reproc`, `pyrmts-engine`
- Secrets `ctbk/r2-*`, `ctbk-reproc/*` (scheduled, 7-day recovery window)
- IAM users `ctbk.dev@github`, `ctbk-heroku`, their groups, and policies `s3-ctbk-rw` (also detached from role `ec2-t2`, which keeps its nj-crashes policy) and `s3-ctbk-ls`

## `s3://ctbk` itself

Lifecycle rules: current objects expire 2027-02-01 (a month's grace for anyone still reading `s3://ctbk` URLs); noncurrent versions a day after becoming noncurrent. The empty bucket stays, so nobody else can claim the name and serve files at URLs that have circulated for years. It cost ~$20/mo (storage, plus 191 GB/mo of public egress in Dec 2026).

## Repo

READMEs and the `ctbk` CLI help link `ctbk.dev/files/<prefix>` instead of the S3 listing; `/api/files` also lists `aggregated/`, `csvs/`, `archive/`. `.dvc/config` drops the `s3` remote (and the dead `e` one).

## Left for the owner

- Revoke the GitHub token whose copy lived in `ctbk-reproc/github-rw-token` (deleting the secret doesn't revoke it), and the RAC-account R2 tokens behind `ctbk/r2-*`.
