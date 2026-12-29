"""Hosted movie export: tk's `MovieService` (gateway, private bucket, Fargate Spot queue) and the D1 database of sign-ins and jobs."""
import pulumi
import pulumi_cloudflare as cf
from tk_movie_infra import MovieService

from aws_hccs import BATCH_SG, BATCH_SUBNETS

# tk's runner image (tk bad7674e, `movie-runner.yml`), by digest
MOVIE_RUNNER = 'ghcr.io/hudcostreets/tk-movie-runner@sha256:63dab2992706653069c2aacab7a56f14e3d74ce7331bbc2cf7d5e54ba124826e'


def provision(account_id) -> None:
    config = pulumi.Config()
    db = cf.D1Database('ctbk-movies', account_id=account_id, name='ctbk-movies', read_replication={'mode': 'disabled'})
    # `tk-movie/worker`'s `gatewayRenderer` calls this gateway
    mv = MovieService('ctbk-mv', site='ctbk', origin='https://ctbk.dev', paths=['/timelapse'], image=MOVIE_RUNNER,
                      secret=config.require_secret('movie_gateway_key'), subnets=BATCH_SUBNETS, security_groups=[BATCH_SG])
    pulumi.export('mv_gateway_url', mv.gateway_url)
    pulumi.export('mv_bucket', mv.bucket)
    pulumi.export('mv_parameter_name', mv.parameter_name)
    pulumi.export('movie_database_id', db.id)
