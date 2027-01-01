import { describeContentClass } from './shared-keyed-content-class-fixture';

// nativeMethodMaps (react-native.ts buildRNMaps; c1 review M1): the bridge
// maps, from every ObjC, Java, Kotlin and JS/TS file that writes a bridge
// marker (raw text, comments included, as collectNativeModuleAliases reads
// it). native.js binds geo to Geo, so each background reader's geo.locate
// goes to ios/Zgeo.m. notes.js binding geo a second time (in a comment, as in
// shared-memo-deps-d.test.ts rnAliases) makes the alias ambiguous, and the
// calls move to the first module that exports locate, ios/Aother.m.
const readers = [0, 1, 2, 3].map(k => `src/r${k}.js`);

describeContentClass({
  language: 'React Native',
  classId: 'react-native-bridge',
  sites: ['buildRNMaps'],
  // Neither has a planner, and both get candidates here (shared-memo-deps-d.test.ts rnAliases).
  disabledPasses: ['rnEventEdgesList', 'rnXPlatEdges'],
  fixed: {
    'ios/Aother.m': '#import <React/RCTBridgeModule.h>\n\n@interface Other : NSObject <RCTBridgeModule>\n@end\n\n@implementation Other\n' +
      'RCT_EXPORT_MODULE(Other)\nRCT_EXPORT_METHOD(locate:(RCTResponseSenderBlock)callback) {}\nRCT_EXPORT_METHOD(ping) {}\n@end\n',
    'ios/Zgeo.m': '#import <React/RCTBridgeModule.h>\n\n@interface Geo : NSObject <RCTBridgeModule>\n@end\n\n@implementation Geo\n' +
      'RCT_EXPORT_MODULE(Geo)\nRCT_EXPORT_METHOD(locate:(RCTResponseSenderBlock)callback) {}\n@end\n',
    'native.js': 'export const geo = NativeModules.Geo;\n',
    'src/plain.js': 'export function plain() {}\n',
    ...Object.fromEntries(readers.map((file, k) => [file, `export function r${k}(cb) {\n  geo.locate(cb);\n}\n`])),
  },
  readers,
  plain: 'src/plain.js',
  member: 'notes.js',
  matching: 'export function note() {}\n// const geo = NativeModules.Other;\n',
  notMatching: 'export function note() {}\n// geo stays Geo\n',
  outside: 'notes.txt',
  fixedMembers: ['ios/Aother.m', 'ios/Zgeo.m', 'native.js'],
});
