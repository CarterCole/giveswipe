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
  return config;
};
