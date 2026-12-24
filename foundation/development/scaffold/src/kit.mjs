import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function fail(message) {
  throw new Error(message);
}

function normalizeRelative(relative) {
  if (typeof relative !== 'string' || !relative.trim()) fail('本地运行包清单包含空路径');
  if (relative.includes('\0') || relative.includes('\\')) fail(`本地运行包路径不合法: ${relative}`);
  if (path.posix.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) {
    fail(`本地运行包路径不能是绝对路径: ${relative}`);
  }
  const segments = relative.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    fail(`本地运行包路径越界: ${relative}`);
  }
  return segments.join('/');
}

function isUnder(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function loadLocalKitManifest(kitDir) {
  const root = path.resolve(kitDir);
  const stat = fs.statSync(root, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) fail(`本地运行包不存在: ${root}`);
  const manifestFile = path.join(root, 'kit-manifest.json');
  if (!fs.existsSync(manifestFile)) fail(`本地运行包缺少 kit-manifest.json: ${root}`);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    fail(`本地运行包清单不是有效 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!raw || raw.format !== 1 || raw.name !== 'ains-local-kit') {
    fail('本地运行包清单不兼容（需要 format: 1 与 name: "ains-local-kit"）');
  }
  if (!raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files) || Object.keys(raw.files).length === 0) {
    fail('本地运行包清单缺少文件白名单');
  }
  return { root: fs.realpathSync(root), manifest: raw };
}

export function copyLocalKit(kitDir, destinationDir) {
  const { root, manifest } = loadLocalKitManifest(kitDir);
  const entries = Object.entries(manifest.files).sort((a, b) => a[0].localeCompare(b[0]));
  const validated = [];
  for (const [entryPath, meta] of entries) {
    const relative = normalizeRelative(entryPath);
    if (relative === 'kit-manifest.json') fail('本地运行包清单不能包含自身');
    const source = path.join(root, relative);
    const segments = relative.split('/');
    let cursor = root;
    for (let index = 0; index < segments.length; index += 1) {
      cursor = path.join(cursor, segments[index]);
      const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
      if (!stat) fail(`本地运行包缺少文件: ${relative}`);
      if (stat.isSymbolicLink()) fail(`本地运行包含符号链接，拒绝交付: ${relative}`);
      if (index < segments.length - 1 && !stat.isDirectory()) fail(`本地运行包路径结构不合法: ${relative}`);
      if (index === segments.length - 1 && !stat.isFile()) fail(`本地运行包条目不是普通文件: ${relative}`);
    }
    const real = fs.realpathSync(source);
    if (!isUnder(root, real)) fail(`本地运行包文件越界: ${relative}`);
    const content = fs.readFileSync(real);
    const digest = createHash('sha256').update(content).digest('hex');
    if (!meta || meta.sha256 !== digest || meta.bytes !== content.length) {
      fail(`本地运行包文件摘要不匹配: ${relative}`);
    }
    validated.push({ relative, content });
  }
  const realDestination = path.resolve(destinationDir);
  fs.mkdirSync(realDestination, { recursive: true });
  for (const item of validated) {
    const target = path.join(realDestination, item.relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, item.content);
  }
  fs.copyFileSync(path.join(root, 'kit-manifest.json'), path.join(realDestination, 'kit-manifest.json'));
  return validated.map((item) => item.relative);
}
