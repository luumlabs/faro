#!/usr/bin/env python3
"""Reproduce the Faro adaptation from an immutable, MIT-licensed upstream cut.

This only writes this package's generated Sources/Tests/Plugin directories.
It never installs, runs the Guardian or changes macOS authorization rights.
Faro-specific sources live in Integration/; audited semantic patches in patches/.
"""
from pathlib import Path
import hashlib
import json
import subprocess

ROOT = Path(__file__).resolve().parent
VENDOR = ROOT / 'vendor/ocu'
MANIFEST = json.loads((ROOT / 'upstream.json').read_text())
REPLACEMENTS = [
    ('OpenComputerUseKit', 'FaroLockedUseKit'),
    ('LockedUseNative', 'FaroLockedUseNative'),
    ('OpenComputerUseVersion', 'FaroLockedUseVersion'),
    ('dev.opencomputeruse.locked-use.guardian.dev', 'com.faro.locked-use.guardian'),
    ('dev.opencomputeruse.locked-use', 'com.faro.locked-use'),
    ('com.ifuryst.opencomputeruse.dev', 'com.faro.desktop.dev'),
    ('com.ifuryst.opencomputeruse', 'com.faro.desktop'),
    ('OpenComputerUseLockedUseStaging', 'FaroLockedUseStaging'),
    ('OpenComputerUseLockedUseAuthorizationPlugin', 'FaroLockedUseAuthorizationPlugin'),
    ('/OpenComputerUse/', '/Faro/'),
    ('"OpenComputerUse"', '"Faro"'),
    ('Open Computer Use', 'Faro'),
    ('OCU', 'Faro'),
    ('ocu_', 'faro_'),
]

def destination(path):
    p = Path(path)
    if p.name in {'UnshieldedUnlockDiagnostic.swift', 'LockedUseUnshieldedDiagnostic.swift', 'LockedUseUnshieldedDiagnosticTests.swift'}:
        # Faro has no unshielded profile, including during native validation.
        return None
    if p.name == 'LockedUseDispatchTests.swift':
        # These exercise OCU's SkyClick/Keyboard/ComputerUseService engine,
        # which Faro does not ship. Faro's macctl integration has its own tests.
        return None
    if path == 'apps/OpenComputerUse/Sources/OpenComputerUse/LockedUseConnection.swift':
        return ROOT / 'Sources/FaroLockedUseKit/LockedUseConnection.swift'
    if path.startswith('packages/OpenComputerUseKit/Sources/'):
        return ROOT / 'Sources/FaroLockedUseKit' / p.name.replace('OpenComputerUseVersion', 'FaroLockedUseVersion')
    if path.startswith('packages/LockedUseNative/'):
        return ROOT / 'Sources/FaroLockedUseNative' / p.relative_to('packages/LockedUseNative').as_posix().replace('LockedUseNative.h', 'FaroLockedUseNative.h')
    if path.startswith('packages/OpenComputerUseKit/Tests/'):
        return ROOT / 'Tests/FaroLockedUseKitTests' / p.name
    for part, target in [('Broker', 'FaroLockService'), ('Installer', 'FaroLockInstaller'), ('Guardian', 'FaroGuardian')]:
        if path.startswith('experiments/LockedUse/Sources/' + part + '/'):
            return ROOT / 'Sources' / target / p.name
    if path.startswith('experiments/LockedUse/Tests/GuardianInputTests/'):
        return ROOT / 'Tests/GuardianInputTests' / p.name
    if path.startswith('experiments/LockedUse/AuthorizationPlugin/'):
        return ROOT / 'Plugin' / p.name
    return None

for removed in ('Sources/FaroGuardian/UnshieldedUnlockDiagnostic.swift',
                'Sources/FaroLockedUseKit/LockedUseUnshieldedDiagnostic.swift',
                'Tests/FaroLockedUseKitTests/LockedUseUnshieldedDiagnosticTests.swift'):
    (ROOT / removed).unlink(missing_ok=True)

for item in MANIFEST['files']:
    original = (VENDOR / item['path']).read_bytes()
    if hashlib.sha256(original).hexdigest() != item['sha256']:
        raise SystemExit('Upstream hash mismatch: ' + item['path'])
    target = destination(item['path'])
    if target is None:
        continue
    value = original.decode()
    for old, new in REPLACEMENTS:
        value = value.replace(old, new)
    if target.name == 'LockedUseConnection.swift':
        value = value.replace('import FaroLockedUseKit\n', '')
    if target.name == 'LockedUseTests.swift':
        # Faro has no OCU CLI. Preserve every native session/state-machine test;
        # only the OCU command-line routing test belongs to the excluded engine.
        marker = '    func testCLIRoutesAdministrationLocallyAndRejectsMalformedCommands() throws {'
        value = value[:value.index(marker)] + '}\n'
    target.parent.mkdir(parents=True, exist_ok=True)
    notice = '// Adapted for Faro from iFurySt/open-computer-use (MIT). See vendor/ocu/LICENSE and upstream.json.\n'
    target.write_text(notice + value)

for patch in sorted((ROOT / 'patches').glob('*.patch')):
    subprocess.run(['/usr/bin/patch', '-p1', '--batch', '--forward', '-i', str(patch)], cwd=ROOT, check=True)

for source in (ROOT / 'Integration').rglob('*'):
    if source.is_file():
        target = ROOT / source.relative_to(ROOT / 'Integration')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(source.read_bytes())
print('Prepared Faro native sources from ' + MANIFEST['commit'])
