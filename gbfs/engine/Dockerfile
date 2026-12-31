# ctbk derived image for pyrmts-engine Batch builds: base engine image
# + source factories (`-x ctbk_engine_src:<attr>`). See
# specs/engine-batch-packaging.md (pyrmts) — derived-image pattern (b).
#
# `PYRMTS` pins the base: `engine-image.yml` builds `pyrmts-engine:<rev>`
# from pyrmts' own `python/pyrmts_engine/Dockerfile` at that commit, then
# this image on top, in one job (the base isn't pulled from ECR). By hand,
# from the ctbk REPO ROOT (the context needs ctbk/ + configs/):
#   docker build --platform linux/arm64 -f $c/pyrmts/python/pyrmts_engine/Dockerfile -t pyrmts-engine:<rev> $c/pyrmts   # pyrmts at <rev>
#   docker build --platform linux/arm64 -f gbfs/engine/Dockerfile -t ctbk-engine:$(git rev-parse --short=8 HEAD) .
ARG PYRMTS=fcb036d
FROM pyrmts-engine:${PYRMTS}

# `station_chain` vocab expansion (ctbk_vocab).
RUN pip install --no-cache-dir s2cell==1.8.0

# Flat-module copies: `raw_source.py` / `vocab.py` are deliberately
# ctbk-package-independent (pyrmts + stdlib + s2cell only), so they drop
# onto PYTHONPATH without the rest of the package.
COPY gbfs/engine/ctbk_engine_src.py /app/ctbk_engine_src.py
COPY ctbk/pyramid_cascade/raw_source.py /app/ctbk_raw_source.py
COPY ctbk/pyramid_cascade/smg_source.py /app/ctbk_smg_source.py
COPY ctbk/pyramid_cascade/rides_source.py /app/ctbk_rides_source.py
COPY ctbk/pyramid_cascade/vocab.py /app/ctbk_vocab.py
COPY configs/pyramids/station-vocab.json /app/station-vocab.json
COPY s3/ctbk/stations/station-id-map.json /app/station-id-map.json
COPY gbfs/engine/station-geo.json /app/station-geo.json
ENV PYTHONPATH=/app
# Index each written shard's row groups through the api worker before it's
# registered (configs' `rowGroupIndex`; `ctbk_engine_src.rgi_sink`). The job
# definition supplies `CTBK_REGISTRY_SECRET` (Secrets Manager).
ENV PYRMTS_RGI_SINK=ctbk_engine_src:rgi_sink
ENV CTBK_REGISTRY_URL=https://ctbk-gbfs-api.hccs-ctbk.workers.dev
