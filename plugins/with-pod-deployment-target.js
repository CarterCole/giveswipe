// Xcode 27 refuses pod targets whose IPHONEOS_DEPLOYMENT_TARGET is below 15.0
// (SDWebImage, pulled in by expo-image, still declares 9.0). Raise every pod
// target to the app's own minimum when the Podfile is generated.
const { withPodfile } = require('expo/config-plugins');

const MARKER = '# giveswipe: raise pod deployment targets';
const MIN = '15.1';

module.exports = function withPodDeploymentTarget(config) {
  return withPodfile(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (src.includes(MARKER)) return cfg;
    const hook = 'post_install do |installer|';
    if (!src.includes(hook)) throw new Error('with-pod-deployment-target: no post_install hook in Podfile');
    src = src.replace(
      hook,
      `${hook}
    ${MARKER}
    installer.pods_project.targets.each do |t|
      t.build_configurations.each do |c|
        current = c.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        if current.nil? || Gem::Version.new(current) < Gem::Version.new('${MIN}')
          c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${MIN}'
        end
      end
    end`,
    );
    cfg.modResults.contents = src;
    return cfg;
  });
};
