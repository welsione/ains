import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(moduleDir, '../../..');
export const DEFAULT_TEMPLATE_DIR = process.env.AI_NATIVE_SCAFFOLD_TEMPLATE
  ? path.resolve(process.env.AI_NATIVE_SCAFFOLD_TEMPLATE)
  : path.join(REPO_ROOT, 'templates', 'base');
export const VERSION = '0.1.0';

const EXCLUDED = new Set([
  'node_modules',
  'dist',
  'data',
  'artifacts',
  '.DS_Store',
  'VERIFICATION.md',
]);

const TEMPLATE_TITLE = 'AI 原生交付平台 Demo';
const IDENTITY_FILES = ['README.md', 'web/index.html', 'web/src/App.tsx'];

export const USAGE = `create-ai-native-app — 从模板创建一个 AI 原生开发脚手架项目

用法:
  pnpm create:app <目标目录> [选项]
  node packages/create-ai-native-app/bin/create-ai-native-app.mjs <目标目录> [选项]

选项:
  --name <包名>        package.json 的 name；默认取目标目录名（转小写 kebab-case）
  --title <显示名>     README/页面标题；默认由包名生成
  --no-install         只复制模板，不执行 pnpm install
  --help, -h           显示帮助
  --version, -v        显示版本

示例:
  pnpm create:app ../my-app
  pnpm create:app ../my-app --name acme-orders --title "Acme Orders"
`;

export function sanitizePackageName(raw) {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return value || 'ai-native-app';
}

export function titleize(name) {
  return (
    String(name)
      .split(/[-_.]+/)
      .filter(Boolean)
      .map((word) => word[0].toUpperCase() + word.slice(1))
      .join(' ') || 'AI Native App'
  );
}

export function parseArgs(argv) {
  const result = {
    target: null,
    name: null,
    title: null,
    noInstall: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-v') {
      result.version = true;
    } else if (arg === '--no-install') {
      result.noInstall = true;
    } else if (arg === '--name' || arg === '--title') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} 需要一个值`);
      }
      result[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('--name=')) {
      result.name = arg.slice('--name='.length);
    } else if (arg.startsWith('--title=')) {
      result.title = arg.slice('--title='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`);
    } else if (!result.target) {
      result.target = arg;
    } else {
      throw new Error(`多余参数: ${arg}`);
    }
  }
  return result;
}

function assertTemplate(templateDir) {
  const required = ['package.json', 'README.md', 'contracts', 'server', 'web', 'scripts'];
  for (const item of required) {
    if (!fs.existsSync(path.join(templateDir, item))) {
      throw new Error(`模板目录不完整（缺少 ${item}）: ${templateDir}`);
    }
  }
}

function rewriteIdentity(targetDir, title) {
  for (const relative of IDENTITY_FILES) {
    const file = path.join(targetDir, relative);
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, 'utf8');
    const after = before.split(TEMPLATE_TITLE).join(title);
    if (after !== before) fs.writeFileSync(file, after, 'utf8');
  }
}

export function createProject(options) {
  const targetDir = path.resolve(options.targetDir);
  const templateDir = path.resolve(options.templateDir ?? DEFAULT_TEMPLATE_DIR);
  assertTemplate(templateDir);

  if (fs.existsSync(targetDir)) {
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw new Error(`目标路径已存在且不是目录: ${targetDir}`);
    }
    if (fs.readdirSync(targetDir).length > 0) {
      throw new Error(`目标目录已存在且非空，拒绝覆盖: ${targetDir}`);
    }
    // fs.cpSync copies into an existing directory only if it is removed first.
    fs.rmdirSync(targetDir);
  }

  const packageName = sanitizePackageName(
    options.name ?? path.basename(targetDir),
  );
  const title = options.title?.trim() || titleize(packageName);

  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.cpSync(templateDir, targetDir, {
    recursive: true,
    filter(source) {
      const relative = path.relative(templateDir, source);
      if (!relative) return true;
      return !relative.split(path.sep).some((part) => EXCLUDED.has(part));
    },
  });

  const packageFile = path.join(targetDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  pkg.name = packageName;
  pkg.description = `${title} — AI 原生开发脚手架应用（contract-first template)`;
  fs.writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  rewriteIdentity(targetDir, title);

  if (!options.noInstall) {
    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const result = spawnSync(pnpm, ['install'], {
      cwd: targetDir,
      stdio: 'inherit',
      env: process.env,
    });
    if (result.error) {
      throw new Error(`无法执行 pnpm install: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`pnpm install 失败（退出码 ${result.status}）`);
    }
  }

  return { targetDir, packageName, title, installed: !options.noInstall };
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args.version) {
    console.log(VERSION);
    return;
  }
  if (!args.target) {
    console.error(USAGE);
    throw new Error('必须指定目标目录');
  }

  console.log(`正在从模板创建项目：${DEFAULT_TEMPLATE_DIR}`);
  const result = createProject({
    targetDir: args.target,
    name: args.name ?? undefined,
    title: args.title ?? undefined,
    noInstall: args.noInstall,
  });
  const relative = path.relative(process.cwd(), result.targetDir) || '.';

  console.log('');
  console.log(`✔ 已创建 ${result.title}（${result.packageName}）`);
  console.log(`  目录：${result.targetDir}`);
  console.log(`  依赖：${result.installed ? '已安装' : '未安装（已跳过 --no-install）'}`);
  console.log('');
  console.log('下一步：');
  console.log(`  cd ${relative}`);
  if (!result.installed) console.log('  pnpm install');
  console.log('  pnpm demo      # http://127.0.0.1:8787');
  console.log('  pnpm verify    # 全量验收');
}
