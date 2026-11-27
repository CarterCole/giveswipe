// Wraps app.json so a store build can never ship pointing at localhost.
// Set EXPO_PUBLIC_API_URL for the "production" and "preview" EAS profiles
// (eas env:create, or the Environment variables page on expo.dev).
module.exports = ({ config }) => {
  const profile = process.env.EAS_BUILD_PROFILE;
  if (profile === 'production' || profile === 'preview') {
    const url = process.env.EXPO_PUBLIC_API_URL ?? '';
    if (!url.startsWith('https://')) {
      throw new Error(
        `EXPO_PUBLIC_API_URL must be an https:// URL for the ${profile} build (got "${url}"). ` +
          'iOS blocks plain http, and the default is localhost.',
      );
    }
  }
  // The web export that the server hosts under /app (see the Dockerfile) sets
  // EXPO_BASE_URL=/app, so its script and asset URLs carry that prefix. Unset,
  // which is every other build and normal dev, nothing changes.
  const baseUrl = process.env.EXPO_BASE_URL;
  if (baseUrl) {
    config.experiments = { ...config.experiments, baseUrl };
  }
  return config;
};
