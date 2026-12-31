"""Cloudflare infrastructure for ctbk.dev.

Resources:
- R2 bucket `ctbk` (imported, already exists) + its CORS rules (`hccs` stack)
- D1 database for hot per-day GBFS availability data
- CF Queue receiving R2 event notifications for new per-minute JSONs
- R2 event notification: gbfs/status/*.json → Queue
- `ctbk.dev` zone rules: the `data.ctbk.dev` cache rule and the `www.ctbk.dev` → `ctbk.dev` redirect (`hccs` stack)
"""

import os
import pulumi
import pulumi_cloudflare as cf

config = pulumi.Config()
account_id = os.environ.get('CLOUDFLARE_ACCOUNT_ID') or config.require_secret('cloudflare_account_id')

# ── R2 bucket (imported; created via dashboard 2026-04-06) ────────────
ctbk_bucket = cf.R2Bucket(
    'ctbk',
    account_id=account_id,
    name='ctbk',
    location='ENAM',  # Eastern North America
    opts=pulumi.ResourceOptions(
        import_=f'{account_id}/ctbk/default',
        protect=True,
    ),
)

# ── R2 bucket CORS (browser reads of `data.ctbk.dev`: hyparquet range
# requests need `Content-Range` / `Accept-Ranges` / `Content-Length`
# exposed). `R2BucketCors` doesn't support `pulumi import`: the first
# `up` PUTs these rules over the identical live ones (idempotent).
# `retain_on_delete` so a destroy/rename never strips CORS from the
# live bucket.
if config.get_bool('manage_r2_cors'):
    cf.R2BucketCors(
        'ctbk-cors',
        account_id=account_id,
        bucket_name=ctbk_bucket.name,
        rules=[
            cf.R2BucketCorsRuleArgs(
                allowed=cf.R2BucketCorsRuleAllowedArgs(
                    origins=['*'],
                    methods=['GET', 'HEAD'],
                    headers=['*'],
                ),
                expose_headers=['Accept-Ranges', 'Content-Encoding', 'Content-Length', 'ETag', 'Content-Range'],
                max_age_seconds=3600,
            ),
        ],
        opts=pulumi.ResourceOptions(protect=True, retain_on_delete=True),
    )

# ── Edge cache for `data.ctbk.dev/.dvc/files/md5/…` ───────────────────
# Cloudflare caches by file extension by default, and these content-addressed
# keys have none, so every read went to R2 (`cf-cache-status: DYNAMIC`). Their
# bytes never change, so they're always safe to cache; TTLs follow the
# objects' own `Cache-Control` (the `/stations` manifest's JSONs carry
# `immutable`, via `ctbk gbfs r2 set-headers`), else Cloudflare's defaults.
# CORS stays correct when cached: R2 sends `Access-Control-Allow-Origin: *`
# whether or not a request has an `Origin`. This is the zone's single
# `http_request_cache_settings` entry-point ruleset: a cache rule added in the
# dashboard belongs here too.
CTBK_DEV_ZONE_ID = '4ac745cd1c73fcd3b44121798bac13ff'
if config.get_bool('manage_data_cache_rule'):
    cf.Ruleset(
        'ctbk-dev-cache-rules',
        zone_id=CTBK_DEV_ZONE_ID,
        kind='zone',
        phase='http_request_cache_settings',
        name='ctbk.dev cache rules',
        rules=[
            cf.RulesetRuleArgs(
                ref='data_dvc_cache',
                description='data.ctbk.dev content-addressed DVX blobs: eligible for cache',
                expression='(http.host eq "data.ctbk.dev" and starts_with(http.request.uri.path, "/.dvc/files/md5/"))',
                action='set_cache_settings',
                action_parameters=cf.RulesetRuleActionParametersArgs(
                    cache=True,
                    edge_ttl=cf.RulesetRuleActionParametersEdgeTtlArgs(mode='respect_origin'),
                    browser_ttl=cf.RulesetRuleActionParametersBrowserTtlArgs(mode='respect_origin'),
                ),
                enabled=True,
            ),
        ],
    )

# ── www.ctbk.dev → ctbk.dev ───────────────────────────────────────────
# Cloudflare redirects `www` to the apex (301, path and query kept), under
# the zone's `*.ctbk.dev` edge certificate. The record is proxied so requests reach
# the redirect rule; its target is never contacted. This is the zone's single
# `http_request_dynamic_redirect` entry-point ruleset.
if config.get_bool('manage_www_redirect'):
    cf.DnsRecord(
        'ctbk-dev-www',
        zone_id=CTBK_DEV_ZONE_ID,
        name='www.ctbk.dev',
        type='CNAME',
        content='ctbk.dev',
        proxied=True,
        ttl=1,
    )
    cf.Ruleset(
        'ctbk-dev-redirects',
        zone_id=CTBK_DEV_ZONE_ID,
        kind='zone',
        phase='http_request_dynamic_redirect',
        name='ctbk.dev redirects',
        rules=[
            cf.RulesetRuleArgs(
                ref='www_to_apex',
                description='www.ctbk.dev → ctbk.dev',
                expression='(http.host eq "www.ctbk.dev")',
                action='redirect',
                action_parameters=cf.RulesetRuleActionParametersArgs(
                    from_value=cf.RulesetRuleActionParametersFromValueArgs(
                        status_code=301,
                        target_url=cf.RulesetRuleActionParametersFromValueTargetUrlArgs(
                            expression='concat("https://ctbk.dev", http.request.uri.path)',
                        ),
                        preserve_query_string=True,
                    ),
                ),
                enabled=True,
            ),
        ],
    )

# ── D1 database for current-day GBFS availability ─────────────────────
gbfs_db = cf.D1Database(
    'ctbk-gbfs',
    account_id=account_id,
    name='ctbk-gbfs',
    # Explicit: pulumi-cloudflare ≥ 6.21 sends `read_replication: null` on
    # update when unset, which the D1 API rejects (400, code 7400).
    read_replication={'mode': 'disabled'},
)

# ── CF Queue: per-minute JSON write events from R2 ────────────────────
gbfs_events_queue = cf.Queue(
    'gbfs-status-events',
    account_id=account_id,
    queue_name='gbfs-status-events',
)

# ── R2 → Queue event notification for new per-minute JSONs ────────────
gbfs_event_notification = cf.R2BucketEventNotification(
    'gbfs-status-events-notification',
    account_id=account_id,
    bucket_name=ctbk_bucket.name,
    queue_id=gbfs_events_queue.queue_id,
    rules=[
        cf.R2BucketEventNotificationRuleArgs(
            actions=['PutObject'],
            prefix='gbfs/status/',
            suffix='.json',
        ),
        cf.R2BucketEventNotificationRuleArgs(
            actions=['PutObject'],
            prefix='gbfs/info/',
            suffix='.json',
        ),
    ],
)

# ── Outputs (for wrangler.toml / Worker bindings) ─────────────────────
pulumi.export('r2_bucket', ctbk_bucket.name)
pulumi.export('d1_database_id', gbfs_db.id)
pulumi.export('d1_database_name', gbfs_db.name)
pulumi.export('queue_id', gbfs_events_queue.queue_id)
pulumi.export('queue_name', gbfs_events_queue.queue_name)

# ── Workers (deployed via wrangler from gbfs/{worker,loader,api}/) ────
# Not managed by Pulumi (wrangler is authoritative for script content),
# but recorded here for documentation. Bindings in each wrangler.toml
# reference the Pulumi-provisioned resources above.
WORKERS = {
    'ctbk-gbfs-poller':  'gbfs/worker',  # cron */1 *: poll GBFS → R2
    'ctbk-gbfs-poller-v11': 'gbfs/poller-v11',  # cron */1 *: 1.1 side-poller → R2 probe prefixes
    'ctbk-gbfs-fetch':   'gbfs/fetcher',  # US-placed fetch proxy the pollers call (service binding)
    'ctbk-gbfs-loader':  'gbfs/loader',  # queue consumer: R2 events → D1
    'ctbk-gbfs-api':     'gbfs/api',     # HTTP API: D1 reads, daily cleanup cron
}
pulumi.export('workers', WORKERS)


# ── HCCS AWS account (Lambda cascade, engine + trips-DAG Batch, GHA OIDC) — `hccs` stack ─
if config.get_bool('manage_hccs_aws'):
    import aws_hccs
    aws_hccs.provision()
