import { createHash } from 'node:crypto';
import fs from 'node:fs';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { assertOutputRoot } from './project-config.mjs';
import path from 'node:path';
import { validateModuleSelection } from './modules.mjs';

export const GENERATOR_VERSION = '1';
export const DEFAULT_OUT_DIR = '.ains/generated';
export const DEFAULT_MANIFEST_FILE = '.ains/manifests/contracts.json';
const OWNED_TARGETS = ['modules', 'foundation/contracts'];

export class ContractGenerationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ContractGenerationError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new ContractGenerationError(code, message, details);
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function isPathInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function pascal(value) {
  return String(value)
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function quoteProperty(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function readJsonSource(file, rel) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail('CONTRACT_READ_ERROR', `Cannot read ${rel}: ${error instanceof Error ? error.message : String(error)}`, { source: rel });
  }
  try {
    return { text, raw: JSON.parse(text) };
  } catch (error) {
    fail('INVALID_CONTRACT_JSON', `Invalid JSON in ${rel}: ${error instanceof Error ? error.message : String(error)}`, { source: rel });
  }
}

function listFilesSorted(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(predicate)
    .sort()
    .map((name) => path.join(dir, name));
}

function collectSources({ rootDir, moduleRoots, enabled, baseSchemaDirs }) {
  const resolvedRoot = path.resolve(rootDir);
  const root = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
  const { modules } = validateModuleSelection({
    rootDir: root,
    moduleRoots,
    enabled,
    includeResources: false,
  });
  const schemas = [];
  const capabilities = [];
  const manifestInputs = [];
  for (const module of modules) {
    manifestInputs.push({
      file: module.manifestPath,
      sha256: sha256(fs.readFileSync(path.join(root, module.manifestPath))),
    });
    for (const file of listFilesSorted(path.join(module.dir, 'contracts', 'schemas'), (name) => name.endsWith('.schema.json'))) {
      schemas.push({ moduleId: module.id, file, rel: toPosix(path.relative(root, file)) });
    }
    for (const file of listFilesSorted(path.join(module.dir, 'contracts', 'capabilities'), (name) => name.endsWith('.json'))) {
      capabilities.push({ moduleId: module.id, file, rel: toPosix(path.relative(root, file)) });
    }
  }
  const configuredBaseDirs =
    Array.isArray(baseSchemaDirs) && baseSchemaDirs.length > 0
      ? baseSchemaDirs
      : ['foundation/runtime/contracts/schemas'];
  const seenBaseFiles = new Set();
  for (const baseDir of configuredBaseDirs) {
    const resolvedBase = path.resolve(root, baseDir);
    if (!fs.existsSync(resolvedBase)) continue;
    if (!isPathInsideRoot(root, resolvedBase)) {
      fail('SCHEMA_BASE_DIR_ESCAPE', `Base schema directory must stay inside the project root: ${baseDir}`, { source: baseDir });
    }
    for (const file of listFilesSorted(resolvedBase, (name) => name.endsWith('.schema.json'))) {
      const rel = toPosix(path.relative(root, file));
      if (seenBaseFiles.has(rel)) continue;
      seenBaseFiles.add(rel);
      schemas.push({ moduleId: 'foundation', file, rel });
    }
  }
  schemas.sort((a, b) => a.rel.localeCompare(b.rel));
  capabilities.sort((a, b) => a.rel.localeCompare(b.rel));
  for (const source of [...schemas, ...capabilities]) {
    manifestInputs.push({
      file: source.rel,
      sha256: sha256(fs.readFileSync(source.file)),
    });
  }
  return { root, modules, schemas, capabilities, manifestInputs };
}

function schemaOutputPath(source, raw) {
  const fileName = path.basename(source.file);
  const stem = fileName.replace(/\.schema\.json$/, '');
  const versioned = stem.match(/^(.+)\.v(\d+)$/);
  const base = versioned ? versioned[1] : stem;
  const version = versioned ? Number(versioned[2]) : null;
  const suffix = version !== null ? `/v${version}` : '';
  const prefix = source.moduleId === 'foundation' ? 'foundation/contracts' : `modules/${source.moduleId}/contracts`;
  const outputRel = `${prefix}/${base}${suffix}.ts`;
  const versionSuffix = version !== null ? `V${version}` : '';
  const rawTitle = typeof raw?.title === 'string' && raw.title.trim() ? raw.title.trim() : '';
  let typeName = rawTitle ? rawTitle : `${pascal(base)}${versionSuffix}`;
  if (version !== null && rawTitle && !rawTitle.endsWith(versionSuffix)) {
    typeName = `${rawTitle}${versionSuffix}`;
  }
  return { outputRel, typeName, base, version };
}

function capabilityOutputPath(moduleId, raw) {
  if (!raw || typeof raw !== 'object') {
    fail('CAPABILITY_CONTRACT_INVALID', `Capability contract must be an object`, {});
  }
  if (typeof raw.key !== 'string' || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/.test(raw.key)) {
    fail('CAPABILITY_CONTRACT_INVALID', `Invalid or missing capability key: ${String(raw.key)}`, { field: 'key' });
  }
  if (!Number.isInteger(raw.version) || raw.version < 1) {
    fail('CAPABILITY_CONTRACT_INVALID', `Invalid or missing capability version for ${raw.key}`, { field: 'version' });
  }
  if (!raw.inputSchema || typeof raw.inputSchema !== 'object') {
    fail('CAPABILITY_CONTRACT_INVALID', `Capability ${raw.key}@${raw.version} is missing inputSchema`, { field: 'inputSchema' });
  }
  if (!raw.outputSchema || typeof raw.outputSchema !== 'object') {
    fail('CAPABILITY_CONTRACT_INVALID', `Capability ${raw.key}@${raw.version} is missing outputSchema`, { field: 'outputSchema' });
  }
  const slug = raw.key.split('.').join('/');
  const prefix = pascal(raw.key);
  return {
    outputRel: `modules/${moduleId}/contracts/${slug}/v${raw.version}.ts`,
    inputType: `${prefix}V${raw.version}Input`,
    outputType: `${prefix}V${raw.version}Output`,
    ref: `${raw.key}@${raw.version}`,
  };
}

function relativeImportPath(fromRel, toRel) {
  let relative = path.posix.relative(path.posix.dirname(fromRel), toRel);
  if (!relative.startsWith('.')) relative = `./${relative}`;
  return relative.replace(/\.ts$/, '.js');
}

function createTypeRenderer({ sourceRel, currentRel, idMap, imports }) {
  const renderType = (schema, trail = '', indent = '') => {
    if (!schema || typeof schema !== 'object') return 'unknown';
    const refPath = trail ? `${trail}.$ref` : '$ref';
    if (typeof schema.$ref === 'string') {
      const target = idMap.get(schema.$ref);
      if (!target) {
        fail(
          'UNRESOLVED_SCHEMA_REF',
          `Unresolved schema $ref in ${sourceRel} at ${trail || '/'}: ${schema.$ref}`,
          { source: sourceRel, trail, ref: schema.$ref },
        );
      }
      if (target.outputRel !== currentRel) {
        imports.set(`${target.typeName}\u0000${relativeImportPath(currentRel, target.outputRel)}`, {
          name: target.typeName,
          from: relativeImportPath(currentRel, target.outputRel),
        });
      }
      if (trail && schema.description !== undefined) {
        // descriptions do not alter the referenced type
      }
      return target.typeName;
    }
    if (Array.isArray(schema.enum)) {
      return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
    }
    if (Object.hasOwn(schema, 'const')) return JSON.stringify(schema.const);
    if (Array.isArray(schema.type)) {
      const rendered = schema.type.map((type) =>
        renderType({ ...schema, type }, trail, indent),
      );
      return Array.from(new Set(rendered)).join(' | ');
    }
    if (schema.type === 'null') return 'null';
    if (schema.type === 'string') return 'string';
    if (schema.type === 'integer' || schema.type === 'number') return 'number';
    if (schema.type === 'boolean') return 'boolean';
    if (schema.type === 'array') {
      return `Array<${renderType(schema.items ?? {}, `${trail}[0]`, indent)}>`;
    }
    if (schema.type === 'object' || schema.properties) {
      if (!schema.properties || Object.keys(schema.properties).length === 0) {
        if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          return `Record<string, ${renderType(
            schema.additionalProperties,
            `${trail}.*`,
            indent,
          )}>`;
        }
        return 'Record<string, unknown>';
      }
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const nextIndent = `${indent}  `;
      const lines = Object.entries(schema.properties).map(([key, value]) => {
        const optional = required.has(key) ? '' : '?';
        const description =
          value && typeof value === 'object' && typeof value.description === 'string'
            ? value.description
            : null;
        const comment = description
          ? `${nextIndent}/** ${description.replace(/\*\//g, '* /')} */\n`
          : '';
        const type = renderType(value, trail ? `${trail}.${key}` : key, nextIndent);
        return `${comment}${nextIndent}${quoteProperty(key)}${optional}: ${type};`;
      });
      return `{\n${lines.join('\n')}\n${indent}}`;
    }
    return 'unknown';
  };
  return renderType;
}

function renderSchemaFile(source, raw, target, idMap) {
  const imports = new Map();
  const renderType = createTypeRenderer({
    sourceRel: source.rel,
    currentRel: target.outputRel,
    idMap,
    imports,
  });
  let body;
  if (raw.type === 'object' && raw.properties) {
    const required = new Set(Array.isArray(raw.required) ? raw.required : []);
    const lines = Object.entries(raw.properties).map(([key, value]) => {
      const optional = required.has(key) ? '' : '?';
      const description =
        value && typeof value === 'object' && typeof value.description === 'string'
          ? value.description
          : null;
      const comment = description
        ? `  /** ${description.replace(/\*\//g, '* /')} */\n`
        : '';
      const type = renderType(value, `properties.${key}`, '  ');
      return `${comment}  ${quoteProperty(key)}${optional}: ${type};`;
    });
    body = `export interface ${target.typeName} {\n${lines.join('\n')}\n}`;
  } else {
    body = `export type ${target.typeName} = ${renderType(raw, '')};`;
  }
  const lines = [
    '// AUTO-GENERATED by foundation/development/generators. DO NOT EDIT.',
    `// Source: ${source.rel}`,
  ];
  if (imports.size > 0) {
    const sorted = Array.from(imports.values()).sort((a, b) =>
      a.from.localeCompare(b.from) || a.name.localeCompare(b.name),
    );
    for (const item of sorted) {
      lines.push(`import type { ${item.name} } from '${item.from}';`);
    }
    lines.push('');
  }
  lines.push(body);
  lines.push('');
  return lines.join('\n');
}

function renderCapabilityFile(source, raw, target, idMap) {
  const imports = new Map();
  const renderType = createTypeRenderer({
    sourceRel: source.rel,
    currentRel: target.outputRel,
    idMap,
    imports,
  });
  const bodyLines = [];
  for (const direction of ['input', 'output']) {
    const schema = raw[`${direction}Schema`];
    const typeName = direction === 'input' ? target.inputType : target.outputType;
    if (schema.type === 'object' && schema.properties) {
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const fieldLines = Object.entries(schema.properties).map(([key, value]) => {
        const optional = required.has(key) ? '' : '?';
        const description =
          value && typeof value === 'object' && typeof value.description === 'string'
            ? value.description
            : null;
        const comment = description
          ? `  /** ${description.replace(/\*\//g, '* /')} */\n`
          : '';
        const type = renderType(value, `${direction}Schema.properties.${key}`, '  ');
        return `${comment}  ${quoteProperty(key)}${optional}: ${type};`;
      });
      bodyLines.push(`export interface ${typeName} {\n${fieldLines.join('\n')}\n}`);
    } else {
      bodyLines.push(
        `export type ${typeName} = ${renderType(schema, `${direction}Schema`)};`,
      );
    }
    bodyLines.push('');
  }
  const lines = [
    '// AUTO-GENERATED by foundation/development/generators. DO NOT EDIT.',
    `// Source: ${source.rel}`,
  ];
  if (imports.size > 0) {
    const sorted = Array.from(imports.values()).sort((a, b) =>
      a.from.localeCompare(b.from) || a.name.localeCompare(b.name),
    );
    for (const item of sorted) {
      lines.push(`import type { ${item.name} } from '${item.from}';`);
    }
    lines.push('');
  }
  lines.push(...bodyLines);
  return lines.join('\n');
}

function renderIndexFile(prefix, files) {
  const indexRel = `${prefix}/index.ts`;
  const lines = [
    '// AUTO-GENERATED by foundation/development/generators. DO NOT EDIT.',
  ];
  for (const file of files) {
    if (file === indexRel) continue;
    lines.push(`export type * from '${relativeImportPath(indexRel, file)}';`);
  }
  lines.push('');
  return lines.join('\n');
}

// Standard record pages use the input model's x-ains.title as their only display title.
// Keep legacy pages that repeat the same title, but report a conflict with both paths
// when the page still carries a different schema.title, and ignore ordinary custom pages.
function pageApiTargetsRecord(api, modelId) {
  const base = '/api/records/' + modelId;
  if (typeof api === 'string') {
    const target = api.replace(/^(?:get|post|put|delete):/i, '').split('?')[0].replace(/\/+$/, '');
    return target === base;
  }
  if (api && typeof api === 'object' && !Array.isArray(api) && typeof api.url === 'string') {
    return pageApiTargetsRecord(api.url, modelId);
  }
  return false;
}

function isStandardRecordPage(raw, modelId) {
  const pageSchema = raw?.schema;
  if (!pageSchema || typeof pageSchema !== 'object') return false;
  for (const marker of [pageSchema['x-ains'], raw['x-ains']]) {
    if (marker && typeof marker === 'object' && marker.kind === 'record' && marker.id === modelId) return true;
  }
  const body = Array.isArray(pageSchema.body) ? pageSchema.body : [];
  let hasTable2 = false;
  let hasCrud = false;
  const walk = node => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.type === 'table2' && pageApiTargetsRecord(node.api, modelId)) hasTable2 = true;
    if (node.type === 'crud' && pageApiTargetsRecord(node.api, modelId)) hasCrud = true;
    for (const child of Object.values(node)) walk(child);
  };
  walk(body);
  return hasTable2 && hasCrud;
}

export function findStandardRecordTitleConflicts({ rootDir, modules }) {
  const root = path.resolve(rootDir);
  const conflicts = [];
  for (const module of modules ?? []) {
    const models = [];
    for (const file of listFilesSorted(path.join(module.dir, 'contracts', 'schemas'), (name) => name.endsWith('.schema.json'))) {
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      const info = raw && typeof raw === 'object' ? raw['x-ains'] : null;
      if (!info || typeof info !== 'object' || typeof info.id !== 'string' || !info.id ||
          typeof info.title !== 'string' || !info.title.trim()) continue;
      models.push({
        id: info.id,
        title: info.title,
        file: toPosix(path.relative(root, file)),
      });
    }
    if (models.length === 0) continue;
    for (const relative of ['frontend/pages', 'contracts/pages']) {
      const dir = path.join(module.dir, relative);
      for (const file of listFilesSorted(dir, (name) => /^(.+)\.page\.v(\d+)\.json$/.test(name))) {
        let raw;
        try {
          raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch {
          continue;
        }
        if (!raw || typeof raw !== 'object' || typeof raw.pageId !== 'string') continue;
        const pageSchema = raw.schema;
        if (!pageSchema || typeof pageSchema !== 'object') continue;
        const pageFile = toPosix(path.relative(root, file));
        for (const model of models) {
          if (raw.pageId !== model.id) continue;
          if (!isStandardRecordPage(raw, model.id)) continue;
          if (typeof pageSchema.title !== 'string' || !pageSchema.title.trim()) continue;
          if (pageSchema.title === model.title) continue;
          const suggestion = `删除 ${pageFile} 中的 schema.title（唯一显示标题来自 ${model.file} 的 x-ains.title），或将其改为 "${model.title}"，然后运行 pnpm generate:contracts`;
          const message = `标准记录页标题冲突：${model.file} 的 x-ains.title 为 "${model.title}"，但 ${pageFile} 的 schema.title 为 "${pageSchema.title}"。${suggestion}`;
          conflicts.push({
            code: 'STANDARD_RECORD_TITLE_CONFLICT',
            moduleId: module.id,
            modelId: model.id,
            schema: model.file,
            page: pageFile,
            modelTitle: model.title,
            pageTitle: pageSchema.title,
            suggestion,
            message,
          });
        }
      }
    }
  }
  return conflicts;
}

export function renderContracts(options) {
  const { root, modules, schemas, capabilities, manifestInputs } = collectSources(options);
  const titleConflicts = findStandardRecordTitleConflicts({ rootDir: root, modules });
  if (titleConflicts.length > 0) {
    const conflict = titleConflicts[0];
    fail(conflict.code, conflict.message, {
      moduleId: conflict.moduleId,
      modelId: conflict.modelId,
      files: [conflict.schema, conflict.page],
      schema: conflict.schema,
      page: conflict.page,
      modelTitle: conflict.modelTitle,
      pageTitle: conflict.pageTitle,
      suggestion: conflict.suggestion,
      conflicts: titleConflicts,
    });
  }
  const parsedSchemas = [];
  const parsedCapabilities = [];
  const outputMap = new Map();
  const idMap = new Map();
  const typeOwner = new Map();

  const registerFile = (outputRel, content, sourceRel) => {
    const existing = outputMap.get(outputRel);
    if (existing) {
      fail(
        'DUPLICATE_GENERATED_PATH',
        `Generated output collision at ${outputRel}: ${existing.source} and ${sourceRel}`,
        { output: outputRel, files: [existing.source, sourceRel] },
      );
    }
    outputMap.set(outputRel, { content, source: sourceRel });
  };
  const registerType = (typeName, sourceRel, outputRel) => {
    if (!typeName) return;
    const owner = typeOwner.get(typeName);
    if (owner && owner.source !== sourceRel) {
      fail(
        'DUPLICATE_TYPE_NAME',
        `Duplicate generated type ${typeName}: ${owner.source} and ${sourceRel}`,
        { typeName, files: [owner.source, sourceRel] },
      );
    }
    typeOwner.set(typeName, { source: sourceRel, outputRel });
  };

  for (const source of schemas) {
    const { raw } = readJsonSource(source.file, source.rel);
    if (!raw || typeof raw !== 'object') {
      fail('SCHEMA_CONTRACT_INVALID', `Schema contract must be an object: ${source.rel}`, { source: source.rel });
    }
    if (raw['x-ains']) {
      const info = raw['x-ains'];
      if (info.id !== source.moduleId || typeof info.title !== 'string' || !info.title.trim() ||
          raw.type !== 'object' || raw.additionalProperties !== false || !Array.isArray(raw.required) ||
          !raw.properties || !Object.keys(raw.properties).length ||
          raw.required.some(key => !Object.hasOwn(raw.properties, key))) {
        fail('INVALID_MODEL', source.rel + ': invalid record definition');
      }
      for (const [key, field] of Object.entries(raw.properties)) {
        if (!/^[a-z][a-zA-Z0-9]*$/.test(key) || ['constructor', 'prototype'].includes(key) ||
            typeof field?.title !== 'string' || !field.title.trim() || !['string', 'number', 'integer'].includes(field.type) ||
            (field.enum && (field.type !== 'string' || !Array.isArray(field.enum) || field.enum.some(v => typeof v !== 'string' || !v)))) {
          fail('INVALID_MODEL', source.rel + ': invalid field ' + key);
        }
      }
      try {
        const validator = new Ajv({ strict: false });
        addFormats(validator);
        validator.compile(raw);
      } catch (err) {
        fail('INVALID_MODEL', source.rel + ': ' + err.message);
      }
    }
    const target = schemaOutputPath(source, raw);
    parsedSchemas.push({ source, raw, target });
    if (raw.$id !== undefined) {
      if (typeof raw.$id !== 'string' || !raw.$id) {
        fail('SCHEMA_CONTRACT_INVALID', `Schema $id must be a non-empty string in ${source.rel}`, { source: source.rel, field: '$id' });
      }
      const existing = idMap.get(raw.$id);
      if (existing && existing.source !== source.rel) {
        fail(
          'DUPLICATE_SCHEMA_ID',
          `Duplicate schema $id ${raw.$id}: ${existing.source} and ${source.rel}`,
          { id: raw.$id, files: [existing.source, source.rel] },
        );
      }
      idMap.set(raw.$id, target);
    }
  }

  for (const source of capabilities) {
    const { raw } = readJsonSource(source.file, source.rel);
    let target;
    try {
      target = capabilityOutputPath(source.moduleId, raw);
    } catch (error) {
      if (error instanceof ContractGenerationError) {
        fail(error.code, `${source.rel}: ${error.message}${error.details?.field ? ` (field: ${error.details.field})` : ''}`, { ...error.details, source: source.rel });
      }
      throw error;
    }
    if (raw.examples) {
      for (const direction of ['input', 'output']) {
        const validator = new Ajv({ strict: false });
        addFormats(validator);
        try {
          if (!validator.validate(raw[direction + 'Schema'], raw.examples[direction])) {
            throw new Error(validator.errorsText());
          }
        } catch (error) {
          fail('INVALID_EXAMPLE', source.rel + ' examples.' + direction + ': ' + error.message);
        }
      }
    }
    parsedCapabilities.push({ source, raw, target });
  }

  for (const item of parsedSchemas) {
    const content = renderSchemaFile(item.source, item.raw, item.target, idMap);
    registerFile(item.target.outputRel, content, item.source.rel);
    registerType(item.target.typeName, item.source.rel, item.target.outputRel);
  }
  for (const item of parsedCapabilities) {
    const content = renderCapabilityFile(item.source, item.raw, item.target, idMap);
    registerFile(item.target.outputRel, content, item.source.rel);
    registerType(item.target.inputType, item.source.rel, item.target.outputRel);
    registerType(item.target.outputType, item.source.rel, item.target.outputRel);
  }

  // Per-module and foundation type indexes.
  const moduleFiles = new Map();
  for (const outputRel of outputMap.keys()) {
    const match = outputRel.match(/^modules\/([^/]+)\/contracts\/(.+)$/);
    if (match) {
      const list = moduleFiles.get(match[1]) ?? [];
      list.push(outputRel);
      moduleFiles.set(match[1], list);
    }
  }
  for (const [moduleId, files] of Array.from(moduleFiles.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const indexRel = `modules/${moduleId}/contracts/index.ts`;
    const content = renderIndexFile(`modules/${moduleId}/contracts`, files.sort());
    registerFile(indexRel, content, `modules/${moduleId}/contracts/index.ts`);
  }
  const foundationFiles = Array.from(outputMap.keys()).filter((rel) => rel.startsWith('foundation/contracts/'));
  if (foundationFiles.length > 0) {
    const indexRel = 'foundation/contracts/index.ts';
    const content = renderIndexFile('foundation/contracts', foundationFiles.sort());
    registerFile(indexRel, content, 'foundation/contracts/index.ts');
  }

  const outputs = Object.fromEntries(
    Array.from(outputMap.entries())
      .map(([rel, value]) => [rel, value.content])
      .sort((a, b) => a[0].localeCompare(b[0])),
  );
  const outputHashes = Object.fromEntries(
    Object.entries(outputs).map(([rel, content]) => [rel, sha256(content)]),
  );
  const capabilityRecords = parsedCapabilities
    .map((item) => ({
      module: item.source.moduleId,
      ref: item.target.ref,
      source: item.source.rel,
      file: item.target.outputRel,
      inputType: item.target.inputType,
      outputType: item.target.outputType,
    }))
    .sort((a, b) => a.ref.localeCompare(b.ref) || a.file.localeCompare(b.file));
  const schemaRecords = parsedSchemas
    .map((item) => ({
      module: item.source.moduleId,
      source: item.source.rel,
      file: item.target.outputRel,
      typeName: item.target.typeName,
      id: item.raw.$id ?? null,
    }))
    .sort((a, b) => a.file.localeCompare(b.file));
  const manifest = {
    format: 1,
    generator: `foundation/development/generators/contracts@${GENERATOR_VERSION}`,
    inputs: manifestInputs.sort((a, b) => a.file.localeCompare(b.file)),
    capabilities: capabilityRecords,
    schemas: schemaRecords,
    outputs: outputHashes,
  };
  return {
    root,
    modules: modules.map((module) => module.id),
    outputs,
    manifest,
    manifestContent: `${JSON.stringify(manifest, null, 2)}\n`,
  };
}

function ownedActualFiles(outDir) {
  const files = new Map();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = toPosix(path.relative(outDir, full));
        files.set(rel, fs.readFileSync(full, 'utf8'));
      }
    }
  };
  for (const target of OWNED_TARGETS) {
    walk(path.join(outDir, target));
  }
  return files;
}

function resolveOptions(options) {
  const root = path.resolve(options.rootDir ?? process.cwd());
  assertOutputRoot(root);
  if ((options.outDir ?? DEFAULT_OUT_DIR) !== DEFAULT_OUT_DIR ||
      (options.manifestFile ?? DEFAULT_MANIFEST_FILE) !== DEFAULT_MANIFEST_FILE) {
    throw new Error('Generated files must use the project .ains directories');
  }
  return {
    rootDir: root,
    moduleRoots: options.moduleRoots ?? defaultModuleRoots(root),
    enabled: options.enabled,
    outDir: path.resolve(root, options.outDir ?? DEFAULT_OUT_DIR),
    manifestFile: path.resolve(root, options.manifestFile ?? DEFAULT_MANIFEST_FILE),
    baseSchemaDirs: options.baseSchemaDirs,
  };
}

function defaultModuleRoots(root) {
  const candidates = ['modules', 'examples/order-analysis/modules'];
  const existing = candidates.filter((dir) => fs.existsSync(path.join(root, dir)));
  return existing.length > 0 ? existing : ['modules'];
}

export function generateContracts(options = {}) {
  const resolved = resolveOptions(options);
  const rendered = renderContracts({
    rootDir: resolved.rootDir,
    moduleRoots: resolved.moduleRoots,
    enabled: resolved.enabled,
    baseSchemaDirs: resolved.baseSchemaDirs,
  });
  const actual = ownedActualFiles(resolved.outDir);
  const expectedKeys = Object.keys(rendered.outputs).sort();
  const actualKeys = Array.from(actual.keys()).sort();
  const filesUnchanged =
    expectedKeys.length === actualKeys.length &&
    expectedKeys.every((key, index) => actualKeys[index] === key && actual.get(key) === rendered.outputs[key]);
  const manifestExists = fs.existsSync(resolved.manifestFile);
  const manifestUnchanged =
    manifestExists && fs.readFileSync(resolved.manifestFile, 'utf8') === rendered.manifestContent;
  if (filesUnchanged && manifestUnchanged) {
    return {
      changed: false,
      files: expectedKeys,
      manifest: rendered.manifest,
      manifestFile: resolved.manifestFile,
    };
  }

  const files = Object.fromEntries(Object.entries(rendered.outputs).map(([name, value]) => ['generated/' + name, value]));
  files['manifests/contracts.json'] = rendered.manifestContent;
  replaceGenerated(resolved.rootDir, files, [...OWNED_TARGETS.map(name => 'generated/' + name), 'manifests/contracts.json']);
  return {
    changed: true,
    files: expectedKeys,
    manifest: rendered.manifest,
    manifestFile: resolved.manifestFile,
  };
}

export function checkContracts(options = {}) {
  const resolved = resolveOptions(options);
  const rendered = renderContracts({
    rootDir: resolved.rootDir,
    moduleRoots: resolved.moduleRoots,
    enabled: resolved.enabled,
    baseSchemaDirs: resolved.baseSchemaDirs,
  });
  const actual = ownedActualFiles(resolved.outDir);
  const issues = [];
  const expectedKeys = Object.keys(rendered.outputs).sort();
  const actualKeys = Array.from(actual.keys()).sort();
  for (const key of expectedKeys) {
    if (!actual.has(key)) {
      issues.push({ code: 'MISSING', file: key, message: `Missing generated contract file: ${key}` });
    } else if (actual.get(key) !== rendered.outputs[key]) {
      issues.push({ code: 'MODIFIED', file: key, message: `Generated contract file was modified manually: ${key}` });
    }
  }
  for (const key of actualKeys) {
    if (!Object.hasOwn(rendered.outputs, key)) {
      issues.push({ code: 'ORPHAN', file: key, message: `Generated contract file has no source contract: ${key}` });
    }
  }
  if (!fs.existsSync(resolved.manifestFile)) {
    issues.push({ code: 'MANIFEST_MISSING', file: path.relative(resolved.rootDir, resolved.manifestFile), message: 'Contract manifest is missing' });
  } else if (fs.readFileSync(resolved.manifestFile, 'utf8') !== rendered.manifestContent) {
    issues.push({ code: 'MANIFEST_MODIFIED', file: path.relative(resolved.rootDir, resolved.manifestFile), message: 'Contract manifest does not match contract sources' });
  }
  return {
    ok: issues.length === 0,
    issues,
    expectedFiles: expectedKeys,
  };
}

// Publish a single generation under a writer lock. Never discard a failed restore.
export function replaceGenerated(root, files, targets) {
  assertOutputRoot(root);
  const allowed = new Set(['generated/modules', 'generated/foundation/contracts', 'generated/registry', 'manifests/contracts.json', 'manifests/modules.json']);
  if (targets.some(name => !allowed.has(name)) ||
      Object.keys(files).some(name => name.includes('\\') || name.split('/').includes('..') ||
        !targets.some(target => name === target || name.startsWith(target + '/')))) {
    throw new Error('Unsafe generated output path');
  }
  const base = path.join(root, '.ains');
  fs.mkdirSync(base, { recursive: true });
  const lock = path.join(base, 'generation.lock');
  const deadline = Date.now() + 15000;
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    }
  }
  const moves = [];
  let restored = true;
  try {
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(lock, 'next', name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    for (const name of targets) {
      const dest = path.join(base, name);
      const old = path.join(lock, 'old', name);
      const next = path.join(lock, 'next', name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(old), { recursive: true });
        fs.renameSync(dest, old);
      }
      moves.push({dest, old});
      if (fs.existsSync(next)) fs.renameSync(next, dest);
    }
  } catch (error) {
    for (const {dest, old} of moves.reverse()) {
      try {
        fs.rmSync(dest, { recursive: true, force: true });
        if (fs.existsSync(old)) fs.renameSync(old, dest);
      } catch { restored = false; }
    }
    if (!restored) throw new Error('Restore failed, inspect ' + lock, { cause: error });
    throw error;
  } finally {
    if (restored) fs.rmSync(lock, { recursive: true, force: true });
  }
}
