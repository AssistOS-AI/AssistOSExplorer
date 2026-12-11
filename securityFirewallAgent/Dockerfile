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
COPY package.json package-lock.json /opt/security-firewall/
RUN npm ci --prefix /opt/security-firewall --ignore-scripts && npm cache clean --force
COPY lib/classifier-models.json /tmp/security-firewall-models/lib/
COPY scripts/install-models.mjs /tmp/security-firewall-models/scripts/
RUN node /tmp/security-firewall-models/scripts/install-models.mjs /opt/security-firewall/models \
    && rm -rf /tmp/security-firewall-models
COPY lib/ /opt/security-firewall/inspector/
USER 1000:1000
