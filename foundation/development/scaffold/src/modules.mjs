import fs from 'node:fs';
import path from 'node:path';

function fail(message) {
  throw new Error(message);
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function isUnder(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function normalizeModuleName(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name)) {
    fail(`示例模块名不合法: ${String(name)}`);
  }
  return name;
}

function assertNoSymlink(pathParts, root) {
  let cursor = root;
  for (const part of pathParts) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) fail(`示例模块文件缺失: ${path.relative(root, cursor)}`);
    if (stat.isSymbolicLink()) fail(`示例模块包含符号链接，拒绝交付: ${path.relative(root, cursor)}`);
  }
}

function relativeSpecifier(fromFile, targetPath) {
  let relative = path.relative(path.dirname(fromFile), targetPath);
  if (!relative.startsWith('.')) relative = `./${relative}`;
  return toPosix(relative);
}

function rewriteImports(content, context) {
  const pattern = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.[^'"]*)\2/g;
  return content.replace(pattern, (match, prefix, quote, specifier) => {
    const { platformFile, platformRoot, destFile, projectRoot, moduleName, exampleModulesRoot } = context;
    const resolved = path.resolve(path.dirname(platformFile), specifier);
    if (!isUnder(platformRoot, resolved)) {
      fail(`示例模块相对导入越出平台源码根: ${path.relative(platformRoot, platformFile)} -> ${specifier}`);
    }
    const relFromRoot = toPosix(path.relative(platformRoot, resolved));
    if (
      relFromRoot.startsWith('foundation/') ||
      relFromRoot.startsWith('modules/governance/') ||
      relFromRoot.startsWith('modules/orchestration/')
    ) {
      const target = path.join(projectRoot, 'vendor', 'ains', relFromRoot);
      return `${prefix}${quote}${relativeSpecifier(destFile, target)}${quote}`;
    }
    if (relFromRoot.startsWith('.ains/generated/')) {
      const target = path.join(projectRoot, relFromRoot);
      return `${prefix}${quote}${relativeSpecifier(destFile, target)}${quote}`;
    }
    if (relFromRoot.startsWith(`${exampleModulesRoot}/${moduleName}/`)) {
      return match;
    }
    fail(
      `示例模块导入了未授权目标: ${path.relative(platformRoot, platformFile)} -> ${specifier}`,
    );
  });
}

function copyModuleFile({
  source,
  relative,
  moduleSourceRoot,
  destinationRoot,
  projectRoot,
  platformRoot,
  moduleName,
  exampleModulesRoot,
}) {
  const destFile = path.join(destinationRoot, relative);
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  if (relative.endsWith('.ts') || relative.endsWith('.tsx')) {
    const content = fs.readFileSync(source, 'utf8');
    const rewritten = rewriteImports(content, {
      platformFile: source,
      platformRoot,
      destFile,
      projectRoot,
      moduleName,
      exampleModulesRoot,
    });
    fs.writeFileSync(destFile, rewritten);
  } else {
    fs.copyFileSync(source, destFile);
  }
}

export function copyExampleModules({
  platformRoot,
  exampleModulesRoot,
  names,
  projectRoot,
}) {
  const root = fs.realpathSync(platformRoot);
  if (!Array.isArray(names) || names.length === 0) return [];
  if (typeof exampleModulesRoot !== 'string' || !exampleModulesRoot.trim()) {
    fail('模板清单 delivery.exampleModulesRoot 缺失');
  }
  const normalizedRoot = exampleModulesRoot.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  const sourceBase = path.resolve(root, normalizedRoot);
  if (
    path.posix.isAbsolute(normalizedRoot) ||
    normalizedRoot.split('/').includes('..') ||
    !isUnder(root, sourceBase)
  ) {
    fail(`示例模块来源根不合法: ${exampleModulesRoot}`);
  }
  const copied = [];
  for (const rawName of names) {
    const moduleName = normalizeModuleName(rawName);
    const moduleDir = path.join(sourceBase, moduleName);
    if (!isUnder(root, moduleDir) || !fs.existsSync(moduleDir) || !fs.statSync(moduleDir).isDirectory()) {
      fail(`示例模块不存在: ${moduleName}`);
    }
    const destinationDir = path.join(path.resolve(projectRoot), 'modules', moduleName);
    const allowed = JSON.parse(fs.readFileSync(new URL('./example-files.json', import.meta.url), 'utf8'))[moduleName];
    if (!allowed) fail('示例模块缺少交付清单: ' + moduleName);
    assertNoSymlink([...normalizedRoot.split('/'), moduleName], root);
    for (const relative of allowed) {
      if (!/^[a-zA-Z0-9_/-][a-zA-Z0-9_./-]*\.(ts|tsx|json|md|css)$/.test(relative) ||
          relative.split('/').some(part => !part || part.startsWith('.'))) {
        fail('不允许的示例文件: ' + relative);
      }
      assertNoSymlink(relative.split('/'), moduleDir);
      const source = path.join(moduleDir, relative);
      if (!fs.statSync(source).isFile() || fs.existsSync(path.join(destinationDir, relative))) {
        fail('示例文件类型错误或目标冲突: ' + relative);
      }
      copyModuleFile({ source, relative, destinationRoot: destinationDir, projectRoot,
        platformRoot: root, moduleName, exampleModulesRoot: normalizedRoot });
      copied.push('modules/' + moduleName + '/' + relative);
    }
  }
  return copied;
}
