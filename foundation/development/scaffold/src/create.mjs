import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyDelivery, loadTemplateManifest } from './copy.mjs';
import { copyLocalKit } from './kit.mjs';
import { copyExampleModules } from './modules.mjs';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(moduleDir, '../../../..');
export const DEFAULT_TEMPLATE_DIR = process.env.AI_NATIVE_SCAFFOLD_TEMPLATE
  ? path.resolve(process.env.AI_NATIVE_SCAFFOLD_TEMPLATE)
  : path.join(REPO_ROOT, 'templates', 'application');
export const DEFAULT_LOCAL_KIT_DIR = process.env.AINS_LOCAL_KIT
  ? path.resolve(process.env.AINS_LOCAL_KIT)
  : path.join(REPO_ROOT, 'dist', 'local-kit');
export const VERSION = '0.1.0';

export const USAGE = `create-ains-app — 从模板创建一个 AINS 应用（AI 原生开发脚手架）

用法:
  pnpm create:app <目标目录> [选项]
  node foundation/development/scaffold/bin/create-ains-app.mjs <目标目录> [选项]

选项:
  --name <包名>        package.json 的 name；默认取目标目录名（转小写 kebab-case）
  --title <显示名>     README/页面标题；默认由包名生成
  --no-examples        省略订单与资料示例，保留平台模块与应用验收
  --no-install         只复制模板与本地运行包，不执行 pnpm install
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
    noExamples: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-v') {
      result.version = true;
    } else if (arg === '--no-examples') {
      result.noExamples = true;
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

function readDeliveryConfig(templateDir) {
  const manifestFile = path.join(templateDir, 'template.manifest.json');
  const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const delivery = raw.delivery;
  if (delivery === undefined) return null;
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) {
    throw new Error('模板交付清单 delivery 必须是对象');
  }
  if (delivery.localKit !== undefined && typeof delivery.localKit !== 'boolean') {
    throw new Error('模板 delivery.localKit 必须是布尔值');
  }
  if (delivery.modules !== undefined && !Array.isArray(delivery.modules)) {
    throw new Error('模板 delivery.modules 必须是数组');
  }
  return delivery;
}

function ensureLocalKit(kitDir) {
  if (!process.env.AINS_LOCAL_KIT && kitDir === path.join(REPO_ROOT, 'dist', 'local-kit')) {
    const generate = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'foundation/development/generators/contracts-cli.mjs'), 'generate'],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    );
    if (generate.status !== 0) {
      throw new Error('无法生成平台契约，无法构建本地运行包');
    }
    const build = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'foundation/development/generators/build.mjs'), 'local-kit'],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    );
    if (build.status !== 0) {
      throw new Error('无法构建本地运行包 dist/local-kit');
    }
  }
  if (!fs.existsSync(path.join(kitDir, 'kit-manifest.json'))) {
    throw new Error(
      `本地运行包不存在: ${kitDir}。请先运行 pnpm build（或设置 AINS_LOCAL_KIT 指向兼容本地运行包）。`,
    );
  }
}

export function createProject(options) {
  const targetDir = path.resolve(options.targetDir);
  const templateDir = path.resolve(options.templateDir ?? DEFAULT_TEMPLATE_DIR);
  loadTemplateManifest(templateDir);
  const delivery = readDeliveryConfig(templateDir);

  const packageName = sanitizePackageName(options.name ?? path.basename(targetDir));
  const title = options.title?.trim() || titleize(packageName);
  const extraFiles = [];

  // The public checkout ships the platform without the optional local demo.
  const noExamples = options.noExamples || (
    templateDir === path.join(REPO_ROOT, 'templates', 'application') &&
    !fs.existsSync(path.join(REPO_ROOT, 'examples/order-analysis/modules'))
  );
  const delivered = copyDelivery({
    templateDir,
    targetDir,
    packageName,
    title,
    noExamples,
    decorate(stageDir) {
      if (!delivery) return;
      if (delivery.localKit === true) {
        const kitDir = path.resolve(options.localKitDir ?? DEFAULT_LOCAL_KIT_DIR);
        ensureLocalKit(kitDir);
        const copied = copyLocalKit(kitDir, path.join(stageDir, 'vendor', 'ains'));
        extraFiles.push(...copied.map((file) => `vendor/ains/${file}`));
      }
      if (noExamples) {
        const configFile = path.join(stageDir, 'ains.config.json');
        const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        config.modules = config.modules.filter(id => !delivery.modules.includes(id));
        fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');
        fs.mkdirSync(path.join(stageDir, 'modules'), { recursive: true });
        fs.writeFileSync(path.join(stageDir, 'modules/.gitkeep'), '', { flag: 'wx' });
        extraFiles.push('modules/.gitkeep');
      } else if (Array.isArray(delivery.modules) && delivery.modules.length > 0) {
        const copied = copyExampleModules({
          platformRoot: REPO_ROOT,
          exampleModulesRoot: delivery.exampleModulesRoot,
          names: delivery.modules,
          projectRoot: stageDir,
        });
        extraFiles.push(...copied);
      }
    },
  });

  if (!options.noInstall) {
    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const result = spawnSync(pnpm, ['install'], {
      cwd: delivered.targetDir,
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

  return {
    targetDir: delivered.targetDir,
    packageName,
    title,
    files: [...delivered.files, ...extraFiles],
    installed: !options.noInstall,
  };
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
    noExamples: args.noExamples,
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
