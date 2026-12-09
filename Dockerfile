ARG VERSION=dev
ARG REVISION=unknown

FROM node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS web
ARG BASE_URL=/nomnomcam
ARG VERSION
ARG REVISION
WORKDIR /src/apps/client
COPY apps/client/package.json apps/client/package-lock.json ./
RUN npm ci
COPY apps/client/ ./
COPY contracts/ /src/contracts/
RUN BASE_URL="${BASE_URL}" EXPO_PUBLIC_BUILD_VERSION="${VERSION}" EXPO_PUBLIC_BUILD_REVISION="${REVISION}" npm run export:web

FROM mcr.microsoft.com/dotnet/sdk:10.0.404-noble@sha256:cf3f65c82e25016f002204a1940137934f5a368b4fa7084b6b744b08a4832eff AS publish
ARG TARGETARCH
WORKDIR /src
COPY global.json Directory.Build.props ./
COPY src/NomNomCam.Api/NomNomCam.Api.csproj src/NomNomCam.Api/packages.lock.json src/NomNomCam.Api/
COPY src/NomNomCam.Core/NomNomCam.Core.csproj src/NomNomCam.Core/packages.lock.json src/NomNomCam.Core/
RUN dotnet restore src/NomNomCam.Api/NomNomCam.Api.csproj --locked-mode
COPY src/ src/
COPY contracts/ contracts/
COPY --from=web /src/apps/client/dist/ src/NomNomCam.Api/wwwroot/
RUN dotnet publish src/NomNomCam.Api/NomNomCam.Api.csproj -c Release --no-restore -o /out /p:UseAppHost=false && \
    case "${TARGETARCH:-amd64}" in amd64) rid=linux-x64 ;; arm64) rid=linux-arm64 ;; *) exit 1 ;; esac && \
    native="/out/runtimes/$rid/native" && \
    test -f "$native/libSkiaSharp.so" && \
    test -f "$native/libonnxruntime.so" && \
    test -s "$native/libcopilot_runtime.so" && \
    test -s "/out/Licenses/Microsoft.Copilot.SDK-LICENSE.txt" && \
    test -s "/out/Licenses/GitHub.Copilot.Runtime-LICENSE.md" && \
    test -s /out/PublicVenues/venues.tsv && test -s /out/PublicVenues/region.json && test -s /out/PublicVenues/NOTICE.txt && \
    test -s "$native/Unicode.LICENSE.txt" && \
    rm -f "$native/copilot" "$native/copilot-runtime" "$native/copilot-launcher" "$native/runtime.node" && \
    find /out/runtimes -mindepth 1 -maxdepth 1 -type d ! -name "$rid" -exec rm -rf {} +

FROM mcr.microsoft.com/dotnet/aspnet:10.0.15-noble@sha256:446dbac5f41166b69462c29c109999b5bfc893993c4fe112cfe4a25e953272c5
ARG BASE_URL=/nomnomcam
ARG VERSION
ARG REVISION
LABEL org.opencontainers.image.title="NomNomCam" \
      org.opencontainers.image.source="https://github.com/long2know/nomnomcam" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV BASE_URL="${BASE_URL}" \
    ASPNETCORE_HTTP_PORTS=8080 \
    COPILOT_TELEMETRY_DISABLED=true \
    NomNomCam__DataDirectory=/data \
    DOTNET_EnableDiagnostics=0
WORKDIR /app
RUN install -d -m 0700 -o "$APP_UID" -g "$APP_UID" /data /data/keys
COPY --from=publish /out/ ./
USER $APP_UID
RUN dotnet NomNomCam.Api.dll --photo-encoder-probe
RUN dotnet NomNomCam.Api.dll --copilot-runtime-probe
EXPOSE 8080
ENTRYPOINT ["dotnet", "NomNomCam.Api.dll"]
