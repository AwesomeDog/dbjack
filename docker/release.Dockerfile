# Release image assembled from the cross-compiled binaries produced by
# .github/workflows/build-and-release.yml. No source, no toolchain, no RUN.
FROM gcr.io/distroless/static-debian13:nonroot
ARG TARGETARCH
COPY --chmod=0755 artifacts/dbjack-linux-${TARGETARCH}/dbjack-linux-${TARGETARCH} /dbjack
WORKDIR /data
EXPOSE 1618
ENTRYPOINT ["/dbjack"]
