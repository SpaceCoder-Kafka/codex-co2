import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('native diagnostic policy accepts only a generated regular export and a bounded local request', { skip: process.platform !== 'darwin' }, async () => {
  // Execute the production policy with synthetic files. This never opens
  // Finder, runs the app or reads any real diagnostics/runtime directory.
  const source = await fs.readFile(new URL('../macos/App.swift', import.meta.url), 'utf8');
  const policy = source.slice(source.indexOf('struct DiagnosticLogPolicy {'), source.indexOf('struct InvitationClipboard {'));
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-native-diagnostics-')));
  try {
    const runtime = path.join(directory, '.coop'), exports = path.join(runtime, 'diagnostics', 'exports');
    await fs.mkdir(exports, { recursive: true });
    const fileName = 'Codex-Co2-diagnostics-20261205T010203Z-0123abcd.json';
    await fs.writeFile(path.join(exports, fileName), '{}\n');
    const alias = 'Codex-Co2-diagnostics-20261205T010204Z-0123abcd.json';
    await fs.symlink(path.join(exports, fileName), path.join(exports, alias));
    const script = path.join(directory, 'main.swift');
    await fs.writeFile(script, 'import Foundation\nimport CoreFoundation\n' + policy + `
let runtime = ${JSON.stringify(runtime)}
let fileName = ${JSON.stringify(fileName)}
precondition(DiagnosticLogPolicy.requestID(["action":"collect", "requestId":1]) == 1)
precondition(DiagnosticLogPolicy.requestID(["action":"collect", "requestId":1_000_000_000]) == 1_000_000_000)
for value: Any in [0, -1, 1_000_000_001, 1.5, true, "1", NSNull()] {
    precondition(DiagnosticLogPolicy.requestID(["action":"collect", "requestId":value]) == nil)
}
precondition(DiagnosticLogPolicy.requestID(["action":"collect", "requestId":1, "path":"/synthetic"]) == nil)
precondition(DiagnosticLogPolicy.requestID(["action":"reveal", "requestId":1]) == nil)
precondition(DiagnosticLogPolicy.file(fileName, runtime: runtime)?.lastPathComponent == fileName)
for name in ["../" + fileName, "nested/" + fileName, fileName + "\\n", fileName + ".tmp", "chosen.json",
    "Codex-Co2-diagnostics-20261205T010203Z-ABCDEF01.json", ${JSON.stringify(alias)},
    "Codex-Co2-diagnostics-20261205T010205Z-0123abcd.json"] {
    precondition(DiagnosticLogPolicy.file(name, runtime: runtime) == nil)
}
let manager = FileManager.default
let exportRoot = URL(fileURLWithPath: runtime).appendingPathComponent("diagnostics/exports")
try manager.moveItem(at: exportRoot, to: exportRoot.appendingPathExtension("original"))
try manager.createSymbolicLink(at: exportRoot, withDestinationURL: exportRoot.appendingPathExtension("original"))
precondition(DiagnosticLogPolicy.file(fileName, runtime: runtime) == nil)
print("native diagnostic policy passed")
`);
    assert.equal(execFileSync('/usr/bin/swift', [script], { encoding: 'utf8', timeout: 30000 }).trim(), 'native diagnostic policy passed');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('diagnostic version metadata comes from the application bundle rather than inherited shell values', { skip: process.platform !== 'darwin' }, async () => {
  const source = await fs.readFile(new URL('../macos/BackgroundService.swift', import.meta.url), 'utf8');
  const environment = source.slice(source.indexOf('    static func environment('), source.indexOf('    static func arguments('));
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-diagnostic-metadata-')));
  try {
    const contents = path.join(directory, 'Synthetic.app', 'Contents'), resources = path.join(contents, 'Resources');
    await fs.mkdir(resources, { recursive: true });
    await fs.writeFile(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.co2.synthetic-diagnostics</string>
<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>0.6.3</string>
<key>CFBundleVersion</key><string>12345</string><key>Co2UpdateChannel</key><string>preview</string></dict></plist>`);
    const desktop = path.join(directory, 'SyntheticDesktop.app');
    const cli = path.join(desktop, 'Contents/Resources/codex-cli');
    await fs.mkdir(cli, { recursive: true });
    await fs.writeFile(path.join(desktop, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string>
<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>26.1204.51411</string></dict></plist>`);
    await fs.writeFile(path.join(cli, 'codex-package.json'), '{"version":"0.176.0-alpha.10","extra":"private-field"}');
    const script = path.join(directory, 'main.swift');
    await fs.writeFile(script, 'import Foundation\nstruct BackgroundConfiguration {\n' + environment + '}\n' + `
let resources = URL(fileURLWithPath: ${JSON.stringify(resources)})
let desktop = URL(fileURLWithPath: ${JSON.stringify(desktop)})
let env = BackgroundConfiguration.environment(resources: resources, desktop: desktop,
    source: ["CO2_DIAGNOSTICS_VERSION":"untrusted", "CO2_DIAGNOSTICS_BUILD":"untrusted", "CO2_DIAGNOSTICS_CHANNEL":"untrusted", "OPENAI_API_KEY":"synthetic-secret"])
precondition(env["CO2_DIAGNOSTICS_VERSION"] == "0.6.3")
precondition(env["CO2_DIAGNOSTICS_BUILD"] == "12345")
precondition(env["CO2_DIAGNOSTICS_CHANNEL"] == "preview")
precondition(env["CO2_DIAGNOSTICS_DESKTOP_VERSION"] == "26.1204.51411")
precondition(env["CO2_DIAGNOSTICS_CLI_VERSION"] == "0.176.0-alpha.10")
precondition(!env.values.contains("private-field"))
precondition(env["OPENAI_API_KEY"] == nil)
let absent = BackgroundConfiguration.environment(resources: resources.appendingPathComponent("absent/Resources"),
    source: ["CO2_DIAGNOSTICS_VERSION":"untrusted", "CO2_DIAGNOSTICS_DESKTOP_VERSION":"1.2.3", "CO2_DIAGNOSTICS_CLI_VERSION":"1.2.3"])
precondition(absent["CO2_DIAGNOSTICS_VERSION"] == nil)
precondition(absent["CO2_DIAGNOSTICS_DESKTOP_VERSION"] == nil && absent["CO2_DIAGNOSTICS_CLI_VERSION"] == nil)
let package = desktop.appendingPathComponent("Contents/Resources/codex-cli/codex-package.json")
try FileManager.default.moveItem(at: package, to: package.appendingPathExtension("copy"))
try FileManager.default.createSymbolicLink(at: package, withDestinationURL: package.appendingPathExtension("copy"))
precondition(BackgroundConfiguration.environment(resources: resources, desktop: desktop)["CO2_DIAGNOSTICS_CLI_VERSION"] == nil)
print("diagnostic metadata passed")
`);
    assert.equal(execFileSync('/usr/bin/swift', [script], { encoding: 'utf8', timeout: 30000 }).trim(), 'diagnostic metadata passed');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
