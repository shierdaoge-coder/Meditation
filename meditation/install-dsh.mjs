import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));
const bundle = '@local/meditation';
const lockEntry = /^      ['"]?@local\/meditation['"]?:\r?\n        specifier: (.+)\r?\n        version: (.+)\r?\n/m;

function missing(error) {
  if (error.code !== 'ENOENT') throw error;
}

function updateLockfile(text, specifier, version, remove) {
  const entry = lockEntry.exec(text);
  if (entry) {
    if (entry[1] !== specifier || entry[2] !== version) throw new Error('同名锁文件条目指向其他来源。');
    return remove ? text.slice(0, entry.index) + text.slice(entry.index + entry[0].length) : text;
  }
  if (text.includes(bundle)) throw new Error('无法定位同名锁文件条目。');
  if (remove) return text;
  const importer = /^importers:\r?\n(?:\r?\n)*  \.:\r?\n    dependencies:\r?\n/m;
  if (!importer.test(text)) throw new Error('无法定位 DSH profile 的根依赖。');
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  return text.replace(importer, header => header + [`      '${bundle}':`, `        specifier: ${specifier}`, `        version: ${version}`, ''].join(newline));
}

async function atomicWrite(file, content) {
  const temporary = `${file}.meditation-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, content, { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(missing);
  }
}

async function isOurLink(target, directory) {
  const details = await fs.lstat(target).catch(missing);
  if (!details) return false;
  if (!details.isSymbolicLink() || relative(await fs.realpath(target), directory) !== '') {
    throw new Error('同名本地插件指向其他来源。');
  }
  return true;
}

async function removeLink(target, directory) {
  if (!await isOurLink(target, directory)) return;
  if (process.platform === 'win32') await fs.rmdir(target);
  else await fs.unlink(target);
}

export async function configureDshProfile(profile, remove = false) {
  profile = await fs.realpath(profile);
  const directory = await fs.realpath(source);
  const manifestPath = join(profile, 'package.json');
  const lockPath = join(profile, 'pnpm-lock.yaml');
  const target = join(profile, 'node_modules', ...bundle.split('/'));
  // Atomic replacement in the profile and a junction to the already prepared local package.
  const guardPath = join(profile, '.meditation-profile.lock');
  const guard = await fs.open(guardPath, 'wx');
  try {
    for (const path of [join(profile, 'node_modules'), dirname(target)]) {
      const details = await fs.lstat(path).catch(missing);
      if (details && !details.isDirectory()) throw new Error('本地依赖目录不是普通目录。');
    }
    const [original, lockfile] = await Promise.all([fs.readFile(manifestPath, 'utf8'), fs.readFile(lockPath, 'utf8')]);
    const manifest = JSON.parse(original.replace(/^\uFEFF/, ''));
    const bundles = manifest.dsh?.profile?.bundles;
    if (!Array.isArray(bundles)) throw new Error('目标不是已初始化的 DSH profile。');
    const dependencies = { ...manifest.dependencies };
    const specifier = `link:${directory.replaceAll('\\', '/')}`;
    const version = `link:${relative(profile, directory).replaceAll('\\', '/')}`;
    if (bundle in dependencies && dependencies[bundle] !== specifier) throw new Error('同名依赖指向其他来源。');
    const nextLock = updateLockfile(lockfile, specifier, version, remove);
    const linked = await isOurLink(target, directory);
    const active = bundles.includes(bundle);
    if (remove ? !linked && !active && !(bundle in dependencies) && nextLock === lockfile
      : linked && active && dependencies[bundle] === specifier && nextLock === lockfile) {
      return { profile, bundle, registered: !remove, changed: false };
    }

    if (remove) delete dependencies[bundle];
    else dependencies[bundle] = specifier;
    manifest.dependencies = dependencies;
    manifest.dsh.profile.bundles = remove ? bundles.filter(name => name !== bundle) : active ? bundles : [...bundles, bundle];
    const nextManifest = JSON.stringify(manifest, null, 2) + '\n';
    const backup = join(directory, '.runtime', 'profile-backup-' + randomUUID());
    await fs.mkdir(backup, { recursive: true });
    await Promise.all([fs.writeFile(join(backup, 'package.json'), original), fs.writeFile(join(backup, 'pnpm-lock.yaml'), lockfile)]);
    if (await fs.readFile(manifestPath, 'utf8') !== original || await fs.readFile(lockPath, 'utf8') !== lockfile) {
      throw new Error('DSH profile 在操作期间发生变化。请完全退出 DSH 后重试。');
    }
    let created = false;
    let lockWritten = false;
    let manifestWritten = false;
    try {
      if (!remove && !linked) {
        await fs.mkdir(dirname(target), { recursive: true });
        await fs.symlink(directory, target, process.platform === 'win32' ? 'junction' : 'dir');
        created = true;
      }
      if (nextLock !== lockfile) {
        await atomicWrite(lockPath, nextLock);
        lockWritten = true;
      }
      if (nextManifest !== original) {
        await atomicWrite(manifestPath, nextManifest);
        manifestWritten = true;
      }
      if (remove && linked) await removeLink(target, directory);
    } catch (error) {
      if (manifestWritten) await atomicWrite(manifestPath, original);
      if (lockWritten) await atomicWrite(lockPath, lockfile);
      if (created) await removeLink(target, directory);
      throw error;
    }
    return { profile, bundle, registered: !remove, changed: true, backup };
  } finally {
    await guard.close();
    await fs.unlink(guardPath);
  }
}

if (process.argv[1] && relative(resolve(process.argv[1]), fileURLToPath(import.meta.url)) === '') {
  try {
    const [profile, mode] = process.argv.slice(2);
    if (!profile || !isAbsolute(profile) || (mode !== undefined && mode !== '--remove') || process.argv.length > 4) {
      throw new Error('Usage: node install-dsh.mjs <absolute-profile-directory> [--remove]');
    }
    const manifest = JSON.parse(await fs.readFile(join(source, 'package.json'), 'utf8'));
    if (manifest.name !== bundle) throw new Error('Run install-dsh.mjs from the prepared private DSH package');
    console.log(JSON.stringify(await configureDshProfile(profile, mode === '--remove'), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
