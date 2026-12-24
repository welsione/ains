import path from 'node:path';
import { CoreError } from '../core/errors.ts';
export const dbError = (message: string) => new CoreError(message);
export const joinPath = path.join;
