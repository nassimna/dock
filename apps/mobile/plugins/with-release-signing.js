const { withAppBuildGradle } = require("expo/config-plugins");

module.exports = function withReleaseSigning(config, { enabled }) {
  return withAppBuildGradle(config, (config) => {
    if (config.modResults.language !== "groovy") {
      throw new Error(
        "Rivnote release signing requires the Expo Groovy Android template.",
      );
    }
    config.modResults.contents = config.modResults.contents.replace(
      /\n\/\/ (?:Dock|Rivnote) release signing[\s\S]*?android\.buildTypes\.release\.signingConfig = android\.signingConfigs\.(?:dock|rivnote)Release\n/,
      "",
    );
    if (enabled) {
      config.modResults.contents += `
// Rivnote release signing
def rivnoteSigningPath = System.getenv("RIVNOTE_ANDROID_SIGNING_PROPERTIES")
if (!rivnoteSigningPath) {
    throw new GradleException("Set RIVNOTE_ANDROID_SIGNING_PROPERTIES to a private signing properties file. Rivnote production builds cannot use the debug key.")
}
def rivnoteSigning = new Properties()
file(rivnoteSigningPath).withInputStream { rivnoteSigning.load(it) }
android.signingConfigs.create("rivnoteRelease") {
    storeFile file(rivnoteSigning.getProperty("storeFile"))
    storePassword rivnoteSigning.getProperty("storePassword")
    keyAlias rivnoteSigning.getProperty("keyAlias")
    keyPassword rivnoteSigning.getProperty("keyPassword")
}
android.buildTypes.release.signingConfig = android.signingConfigs.rivnoteRelease
`;
    }
    return config;
  });
};
