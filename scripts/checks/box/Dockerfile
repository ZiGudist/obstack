# The box every local check runs in: a small stand-in for GitHub's ubuntu-latest,
# with its own Docker daemon.
#
# The Go, Node and Python versions come from the workflows and go.mod of the
# commit being checked (see check.mjs), so they are never written here. Docker 28
# and Helm 3.22 are what the GitHub runner has. kind and kubectl are the versions
# helm/kind-action v1.14.0 installs; workflow.mjs refuses any other version of
# that action, so an upgrade there leads here.
ARG GO_VERSION
ARG NODE_VERSION
ARG PYTHON_VERSION

FROM docker:28.5.2-dind AS docker

FROM golang:${GO_VERSION}-trixie AS go
RUN GOBIN=/out go install sigs.k8s.io/kind@v0.31.0

FROM node:${NODE_VERSION}-trixie-slim AS node

FROM registry.k8s.io/kubectl:v1.35.0 AS kubectl

FROM python:${PYTHON_VERSION}-slim-trixie

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates chromium curl fonts-liberation git iproute2 iptables jq kmod lsof \
      openssl procps sudo tini unzip wget xz-utils zip \
 && rm -rf /var/lib/apt/lists/*

ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) sum=896cf63684a42a723d61c980369d6e588330927deb13676ca0d85006dd6da0ea ;; \
      arm64) sum=4c29e286b279d170fa048ddfc3e4e83dcd069ca9c52102766ba672d7149e694d ;; \
      *) echo "no Helm checksum for $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSLo /tmp/helm.tgz "https://get.helm.sh/helm-v3.22.1-linux-${TARGETARCH}.tar.gz" \
 && echo "$sum  /tmp/helm.tgz" | sha256sum -c - \
 && tar -xzf /tmp/helm.tgz -C /usr/local/bin --strip-components=1 "linux-${TARGETARCH}/helm" \
 && rm /tmp/helm.tgz

COPY --from=docker /usr/local/bin/ /usr/local/bin/
COPY --from=docker /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
COPY --from=go /usr/local/go/ /usr/local/go/
COPY --from=go /out/kind /usr/local/bin/kind
COPY --from=kubectl /bin/kubectl /usr/local/bin/kubectl
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/ /usr/local/lib/node_modules/
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# As on GitHub, the steps run as an ordinary user who may use Docker and sudo.
RUN groupadd docker \
 && useradd --create-home --uid 1001 --groups docker --shell /bin/bash runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner

ENV PATH=/usr/local/go/bin:/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin
# check.mjs sends the scripts and the commit as a tar file on stdin, so changing those doesn't
# rebuild this image.
ENTRYPOINT ["tini", "-g", "--", "bash", "-ec", "mkdir /checks; tar -xC /checks; exec bash /checks/start.sh < /dev/null"]
