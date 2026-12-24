import fs from 'node:fs';
import path from 'node:path';

export interface ServiceDescription {
  serviceId: string;
  title: string;
  description: string;
  maintainer?: string;
  order?: number;
}

export interface ServiceCatalog {
  get(serviceId: string): ServiceDescription | undefined;
  list(): ServiceDescription[];
}

const SERVICE_ID = /^[a-z][a-z0-9-]*$/;

function parseDescription(file: string): ServiceDescription {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (
    typeof raw.serviceId !== 'string' ||
    !SERVICE_ID.test(raw.serviceId) ||
    typeof raw.title !== 'string' ||
    raw.title.trim().length === 0 ||
    typeof raw.description !== 'string' ||
    raw.description.trim().length === 0 ||
    (raw.maintainer !== undefined && typeof raw.maintainer !== 'string') ||
    (raw.order !== undefined && (!Number.isInteger(raw.order) || (raw.order as number) < 0))
  ) {
    throw new Error(`Invalid service description: ${file}`);
  }
  return {
    serviceId: raw.serviceId,
    title: raw.title,
    description: raw.description,
    ...(typeof raw.maintainer === 'string' ? { maintainer: raw.maintainer } : {}),
    ...(typeof raw.order === 'number' ? { order: raw.order } : {}),
  };
}

export function loadServiceDescriptions(dirs: string | string[]): ServiceCatalog {
  const list = typeof dirs === 'string' ? [dirs] : dirs;
  const map = new Map<string, ServiceDescription>();
  for (const dir of list) {
    if (!fs.existsSync(dir)) continue;
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    for (const file of files) {
      const description = parseDescription(path.join(dir, file));
      const prior = map.get(description.serviceId);
      if (prior) {
        throw new Error(`Duplicate service description: ${description.serviceId}`);
      }
      map.set(description.serviceId, description);
    }
  }
  return {
    get(serviceId) {
      return map.get(serviceId);
    },
    list() {
      return Array.from(map.values()).sort((left, right) => {
        const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
        const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
        return leftOrder === rightOrder
          ? left.serviceId.localeCompare(right.serviceId)
          : leftOrder - rightOrder;
      });
    },
  };
}
