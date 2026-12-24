# Build context is services/ingest — the module is self-contained (D2).
FROM golang:1.26.12-alpine AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ingest ./cmd/ingest

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/ingest /ingest
# Copies of the repository's own two files: the build context stops at this
# module. licences/licences_test.go fails when they differ from the originals.
COPY licences/LICENSE licences/LICENSING.md /licences/
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"
USER nonroot:nonroot
EXPOSE 4317 4318 8080
ENTRYPOINT ["/ingest"]
