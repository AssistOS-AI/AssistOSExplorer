ARG BASE_IMAGE=docker.io/assistos/ploinky-node@sha256:accd925fcbf460c1f4c7a5cd9e2d46539c615bbfad2e896cabb7556d8050a669
FROM ${BASE_IMAGE} AS clamav-build
USER root
RUN apt-get update && apt-get install -y --no-install-recommends clamav clamav-freshclam \
    && rm -rf /var/lib/apt/lists/*
RUN freshclam && chmod -R a+rX /var/lib/clamav
RUN dpkg-query -W -f='${Version}' libclamav12 > /tmp/clamav-library-version

FROM ${BASE_IMAGE}
USER root
COPY --from=clamav-build /tmp/clamav-library-version /tmp/clamav-library-version
RUN apt-get update \
    && apt-get install -y --no-install-recommends bubblewrap qpdf "libclamav12=$(cat /tmp/clamav-library-version)" \
    && rm -rf /var/lib/apt/lists/* /tmp/clamav-library-version
COPY --from=clamav-build /usr/bin/clamscan /usr/bin/clamscan
COPY --from=clamav-build /usr/share/doc/clamav/copyright /usr/share/doc/clamav/copyright
COPY --from=clamav-build /var/lib/clamav/ /var/lib/clamav/
COPY package.json package-lock.json /opt/input-guard/
RUN npm ci --prefix /opt/input-guard --ignore-scripts && npm cache clean --force
COPY lib/classifier-models.json /tmp/input-guard-models/lib/
COPY scripts/install-models.mjs /tmp/input-guard-models/scripts/
RUN node /tmp/input-guard-models/scripts/install-models.mjs /opt/input-guard/models \
    && rm -rf /tmp/input-guard-models
COPY lib/ /opt/input-guard/inspector/
USER 1000:1000
