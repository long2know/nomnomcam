const { resolveBaseUrl } = require("./scripts/base-url.cjs");

const baseUrl = resolveBaseUrl(process.env.BASE_URL);

module.exports = {
  name: "NomNomCam",
  slug: "nomnomcam",
  version: "0.1.0",
  scheme: "nomnomcam",
  userInterfaceStyle: "automatic",
  plugins: ["expo-router"],
  web: {
    bundler: "metro",
    output: "single",
    favicon: "./assets/nomnomcam-favicon.png",
  },
  extra: { apiMount: baseUrl === "/" ? "" : baseUrl },
  // Expo prepends this to both Router links and exported asset URLs.
  experiments: baseUrl === "/" ? {} : { baseUrl },
};
