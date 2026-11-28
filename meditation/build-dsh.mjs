import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

const files = [
  'apply-changes.mjs', 'automatic-meditation.mjs', 'bridge-meditation.mjs', 'CHANGE-PLAN.md',
  'daily-settings.mjs', 'dsh-network-recovery.mjs', 'dsh-plugin.mjs', 'dsh-target.mjs',
  'important-prompt-dsh.mjs', 'important-prompt.mjs', 'install-dsh.mjs', 'maintenance-origin.mjs',
  'memory-files.mjs', 'network-recovery-evidence.mjs', 'network-recovery.mjs', 'prepare-materials.mjs', 'read-dialogue.mjs',
];

export async function buildDsh({ directory, settingsFile }) {
  if (!isAbsolute(directory ?? '') || !isAbsolute(settingsFile ?? '')) {
    throw new Error('Expected absolute output directory and settings file paths');
  }
  const settings = JSON.parse((await fs.readFile(settingsFile, 'utf8')).replace(/^\uFEFF/, ''));
  if (!settings?.bindings?.dsh) throw new Error('The selected settings file has no DSH binding');
  const root = await fs.realpath(import.meta.dirname);
  directory = join(await fs.realpath(dirname(directory)), basename(directory));
  const relation = relative(root, directory);
  if (!relation || (relation !== '..' && !relation.startsWith('..' + sep) && !isAbsolute(relation))) {
    throw new Error('Choose a new private package directory outside the release source');
  }
  const source = JSON.parse(await fs.readFile(join(root, 'package.json'), 'utf8'));
  const packageName = '@local/meditation';
  const manifest = { name: packageName, version: source.version, private: true, type: 'module',
    description: source.description, exports: { '.': './dsh-plugin.mjs' }, files: [...files, 'cordis.patch.yml'],
    engines: { node: '>=24', dsh: '0.2.2-rc.3' }, dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
  const patch = ['- insert:', '    - id: meditation', '      name: ' + JSON.stringify(packageName), '      config:',
    '        settings_file: ' + JSON.stringify(settingsFile), ''].join('\n');
  await fs.mkdir(directory);
  for (const file of files) await fs.copyFile(join(root, file), join(directory, file), constants.COPYFILE_EXCL);
  await fs.writeFile(join(directory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  await fs.writeFile(join(directory, 'cordis.patch.yml'), patch, { flag: 'wx' });
  return { directory, name: packageName };
}

if (import.meta.main) {
  try {
    const [settingsFile, directory] = process.argv.slice(2);
    if (process.argv.length !== 4) throw new Error('Usage: node build-dsh.mjs <settings-file> <new-package-directory>');
    console.log(JSON.stringify(await buildDsh({ settingsFile, directory })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
