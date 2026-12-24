import fs from 'node:fs';
import path from 'node:path';

export const MANIFEST_FILE = 'template.manifest.json';
export const DEFAULT_RUNTIME_PATHS = [
  'node_modules',
  'dist',
  'data',
  'artifacts',
  '.ains',
  '.git',
  'coverage',
  'logs',
  'tmp',
  '.cache',
  'playwright-report',
];

const FORBIDDEN_FILE_NAME = /\.(?:log|sqlite|sqlite3|db|sqlite-wal|sqlite-shm|pem|key|p12|pfx)$/i;
const SECRET_FILE_NAME = /^id_(?:rsa|ed25519)(?:\.|$)/i;
const ENV_FILE_NAME = /^\.env(?:\.|$)/;

function fail(message) {
  throw new Error(message);
}

function normalizeRelative(relative, label = '清单') {
  if (typeof relative !== 'string' || !relative.trim()) {
    fail(`${label}包含空路径`);
  }
  if (relative.includes('\0') || relative.includes('\\')) {
    fail(`${label}路径不合法（禁止空字节或反斜杠）: ${relative}`);
  }
  if (path.posix.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) {
    fail(`${label}路径不能为绝对路径: ${relative}`);
  }
  const segments = relative.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail(`${label}路径越界或不规范: ${relative}`);
  }
  const normalized = segments.join('/');
  if (normalized === MANIFEST_FILE) {
    fail(`${label}不能交付模板元数据文件: ${relative}`);
  }
  return normalized;
}

function isUnder(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function assertSafeDeliveryPath(relative, runtimePaths) {
  const segments = relative.split('/');
  if (segments.includes('node_modules') || segments.includes('.git')) {
    fail(`清单包含禁止交付的依赖或 Git 目录: ${relative}`);
  }
  if (runtimePaths.some((entry) => relative === entry || relative.startsWith(`${entry}/`))) {
    fail(`清单包含运行目录: ${relative}`);
  }
  const base = segments[segments.length - 1];
  if (base === '.DS_Store' || SECRET_FILE_NAME.test(base) || FORBIDDEN_FILE_NAME.test(base)) {
    fail(`清单包含禁止交付的临时、数据库、日志或密钥文件: ${relative}`);
  }
  if (ENV_FILE_NAME.test(base) && relative !== '.env.example') {
    fail(`清单包含真实环境文件（只允许根 .env.example）: ${relative}`);
  }
  if (base === '.env.example' && relative !== '.env.example') {
    fail(`只允许项目根的 .env.example: ${relative}`);
  }
}

export function loadTemplateManifest(templateDir) {
  const manifestPath = path.join(templateDir, MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) {
    fail(`模板目录缺少显式交付清单 ${MANIFEST_FILE}: ${templateDir}`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(`模板交付清单不是有效 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!raw || typeof raw !== 'object' || raw.format !== 1) {
    fail('模板交付清单格式版本不支持（需要 format: 1）');
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    fail('模板交付清单必须包含非空 files 文件列表');
  }
  const runtimePaths = Array.isArray(raw.runtimePaths) && raw.runtimePaths.length > 0
    ? raw.runtimePaths
    : DEFAULT_RUNTIME_PATHS;
  const normalizedRuntimePaths = runtimePaths.map((entry) => normalizeRelative(entry, '运行目录'));
  const files = [];
  const seen = new Set();
  for (const entry of raw.files) {
    const normalized = normalizeRelative(entry);
    assertSafeDeliveryPath(normalized, normalizedRuntimePaths);
    const folded = normalized.toLowerCase();
    if (seen.has(folded)) {
      fail(`模板交付清单包含重复路径: ${normalized}`);
    }
    seen.add(folded);
    files.push(normalized);
  }
  if (!seen.has('package.json')) {
    fail('模板交付清单必须包含 package.json');
  }
  const identity = raw.identity ?? {};
  if (typeof identity !== 'object' || identity === null) {
    fail('模板交付清单 identity 必须是对象');
  }
  if (identity.packageDescription !== undefined && typeof identity.packageDescription !== 'string') {
    fail('identity.packageDescription 必须是字符串');
  }
  const identityFiles = [];
  const rules = identity.files ?? [];
  if (!Array.isArray(rules)) fail('identity.files 必须是数组');
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') fail('identity.files 规则必须是对象');
    const file = normalizeRelative(rule.path, 'identity 规则');
    if (!seen.has(file.toLowerCase())) {
      fail(`identity 规则引用了未在交付清单中的文件: ${file}`);
    }
    if (!['markdown-heading', 'html-title', 'jsx-element-text'].includes(rule.kind)) {
      fail(`不支持的 identity 注入类型: ${rule.kind}`);
    }
    if (rule.kind === 'jsx-element-text') {
      if (typeof rule.tag !== 'string' || !/^[A-Za-z][A-Za-z0-9-]*$/.test(rule.tag)) {
        fail('jsx-element-text 需要合法 tag');
      }
      if (rule.attribute !== undefined && (typeof rule.attribute !== 'string' || !/^[A-Za-z_:][A-Za-z0-9_:.-]*$/.test(rule.attribute))) {
        fail('jsx-element-text 的 attribute 不合法');
      }
    }
    identityFiles.push({
      path: file,
      kind: rule.kind,
      tag: rule.tag,
      attribute: rule.attribute,
    });
  }
  return {
    format: 1,
    name: typeof raw.name === 'string' ? raw.name : 'ains-template',
    files,
    runtimePaths: normalizedRuntimePaths,
    identity: {
      packageDescription: identity.packageDescription,
      files: identityFiles,
    },
  };
}

function validateSourceFile(templateReal, relative) {
  const segments = relative.split('/');
  let cursor = templateReal;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) fail(`模板缺少清单文件: ${relative}`);
    if (stat.isSymbolicLink()) {
      fail(`模板包含符号链接，拒绝交付: ${relative}`);
    }
    const last = index === segments.length - 1;
    if (!last && !stat.isDirectory()) {
      fail(`模板路径结构不合法: ${relative}`);
    }
    if (last && !stat.isFile()) {
      fail(`模板清单项不是普通文件: ${relative}`);
    }
  }
  const real = fs.realpathSync(cursor);
  if (!isUnder(templateReal, real)) {
    fail(`模板文件越出模板来源根: ${relative}`);
  }
}

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeJsxText(value) {
  return escapeHtml(value)
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
}

function renderPackageDescription(template, title, name) {
  if (template === undefined) return undefined;
  return template
    .replaceAll('{{title}}', title)
    .replaceAll('{{name}}', name);
}

function applyIdentity(stageDir, manifest, { packageName, title }) {
  const packageFile = path.join(stageDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  pkg.name = packageName;
  const description = renderPackageDescription(
    manifest.identity.packageDescription,
    title,
    packageName,
  );
  if (description !== undefined) pkg.description = description;
  fs.writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  for (const rule of manifest.identity.files) {
    const file = path.join(stageDir, rule.path);
    const before = fs.readFileSync(file, 'utf8');
    let after = before;
    if (rule.kind === 'markdown-heading') {
      if (!/^# .+$/m.test(before)) {
        fail(`identity 规则未匹配到 Markdown 标题: ${rule.path}`);
      }
      after = before.replace(/^# .+$/m, `# ${title}`);
    } else if (rule.kind === 'html-title') {
      const pattern = /<title>[\s\S]*?<\/title>/i;
      if (!pattern.test(before)) {
        fail(`identity 规则未匹配到 <title>: ${rule.path}`);
      }
      after = before.replace(pattern, `<title>${escapeHtml(title)}</title>`);
    } else if (rule.kind === 'jsx-element-text') {
      const attribute = rule.attribute ? `(?=[^>]*\\b${rule.attribute}\\b)` : '';
      const pattern = new RegExp(`(<${rule.tag}\\b${attribute}[^>]*>)[\\s\\S]*?(<\\/${rule.tag}>)`);
      if (!pattern.test(before)) {
        fail(`identity 规则未匹配到 <${rule.tag}>: ${rule.path}`);
      }
      after = before.replace(pattern, `$1${escapeJsxText(title)}$2`);
    }
    if (after !== before) fs.writeFileSync(file, after, 'utf8');
  }
}

function ensureParentDirectories(parent) {
  const missing = [];
  let cursor = path.resolve(parent);
  while (!fs.existsSync(cursor)) {
    missing.push(cursor);
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
  fs.mkdirSync(parent, { recursive: true });
  return missing.reverse();
}

function removeEmptyDirectories(directories) {
  for (const directory of directories.reverse()) {
    try {
      if (fs.existsSync(directory) && fs.readdirSync(directory).length === 0) {
        fs.rmdirSync(directory);
      }
    } catch {
      // Best-effort cleanup of directories this invocation created.
    }
  }
}

export function copyDelivery({ templateDir, targetDir, packageName, title, decorate, noExamples = false }) {
  const templateRoot = path.resolve(templateDir);
  const templateStat = fs.statSync(templateRoot, { throwIfNoEntry: false });
  if (!templateStat || !templateStat.isDirectory()) {
    fail(`模板目录不存在: ${templateRoot}`);
  }
  const templateReal = fs.realpathSync(templateRoot);
  const manifest = loadTemplateManifest(templateRoot);

  const resolvedTarget = path.resolve(targetDir);
  if (resolvedTarget === path.parse(resolvedTarget).root) {
    fail(`拒绝写入文件系统根目录: ${resolvedTarget}`);
  }
  if (
    resolvedTarget === templateRoot ||
    resolvedTarget === templateReal ||
    isUnder(templateRoot, resolvedTarget) ||
    isUnder(templateReal, resolvedTarget)
  ) {
    fail(`目标目录不能位于模板来源目录内: ${resolvedTarget}`);
  }

  const targetStat = fs.lstatSync(resolvedTarget, { throwIfNoEntry: false });
  const targetExistedEmpty = Boolean(targetStat);
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      fail(`目标路径不能是符号链接: ${resolvedTarget}`);
    }
    if (!targetStat.isDirectory()) {
      fail(`目标路径已存在且不是目录: ${resolvedTarget}`);
    }
    if (fs.readdirSync(resolvedTarget).length > 0) {
      fail(`目标目录已存在且非空，拒绝覆盖: ${resolvedTarget}`);
    }
  }

  const replacements = noExamples
    ? JSON.parse(fs.readFileSync(path.join(templateReal, MANIFEST_FILE), 'utf8')).noExamples : [];
  if (!Array.isArray(replacements) || replacements.some(name => !manifest.files.includes(name))) {
    fail('模板未声明有效的无示例文件清单');
  }
  const sourceFile = name => replacements.includes(name) ? 'no-examples/' + name : name;
  // Validate every source entry before writing anything.
  for (const relative of manifest.files) {
    validateSourceFile(templateReal, sourceFile(relative));
  }

  const parent = path.dirname(resolvedTarget);
  let createdParents = [];
  let stage = null;
  try {
    createdParents = ensureParentDirectories(parent);
    stage = fs.mkdtempSync(path.join(parent, '.ains-scaffold-'));
    for (const relative of manifest.files) {
      const destination = path.join(stage, relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(templateReal, sourceFile(relative)), destination);
    }
    applyIdentity(stage, manifest, { packageName, title });
    if (typeof decorate === 'function') {
      decorate(stage);
    }

    if (targetExistedEmpty) {
      const recheck = fs.statSync(resolvedTarget, { throwIfNoEntry: false });
      if (!recheck || !recheck.isDirectory() || fs.readdirSync(resolvedTarget).length > 0) {
        fail(`目标目录在交付前发生变化，拒绝覆盖: ${resolvedTarget}`);
      }
      fs.rmdirSync(resolvedTarget);
    }
    try {
      fs.renameSync(stage, resolvedTarget);
      stage = null;
    } catch (error) {
      if (targetExistedEmpty) {
        fs.mkdirSync(resolvedTarget, { recursive: true });
      }
      throw error;
    }
    return {
      targetDir: resolvedTarget,
      packageName,
      title,
      files: [...manifest.files],
      manifest,
    };
  } catch (error) {
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
    removeEmptyDirectories(createdParents);
    throw error;
  }
}
